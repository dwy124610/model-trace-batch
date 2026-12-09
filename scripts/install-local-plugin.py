#!/usr/bin/env python3
"""Install or verify the local ModelTrace plugin on a running Magpie Mac."""

import argparse
import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import subprocess
import tarfile
import tempfile
import time


ROOT = Path(__file__).resolve().parents[1]
NAME = 'magpie-plugin-model-trace-batch'
CONFIG = Path(os.environ.get('XDG_CONFIG_HOME') or Path.home() / '.config').resolve() / 'magpie'
REGISTRY = CONFIG / 'plugins.json'
RELEASES = Path(os.environ.get('XDG_DATA_HOME') or Path.home() / '.local/share').resolve() / 'magpie-plugin-releases' / NAME
ENTRY = RELEASES / 'current'
NATIVE = ROOT / 'scripts/verify-native.swift'


def command(args):
    result = subprocess.run(args, cwd=ROOT, capture_output=True, text=True, timeout=90)
    if result.returncode != 0:
        if args[0] == 'swift':
            if result.returncode == 77:
                raise ValueError('需要允许运行部署脚本的终端使用辅助功能')
            if result.returncode == 78:
                raise ValueError('请打开 Magpie 原生窗口后验收')
            raise ValueError('原生 Magpie 侧栏未能打开 gpt 降智指纹批检')
        raise ValueError(f'{args[0]} 未完成操作（退出码 {result.returncode}）')
    return result.stdout


def registration(config):
    def matches(spec):
        base = spec.split('#', 1)[0].removeprefix('npm:')
        if base in (NAME, 'github:dwy124610/model-trace-batch') or base.startswith(NAME + '@'):
            return True
        manifest = Path(base) / 'package.json'
        return Path(base).is_absolute() and manifest.is_file() and json.loads(manifest.read_bytes()).get('name') == NAME

    found = [row for row in config['plugins'] if not row.get('off') and matches(row['spec'])]
    if len(found) > 1:
        raise ValueError('Magpie 中有多条已启用的 gpt 降智指纹批检记录')
    return found[0] if found else None


def installed_package(row):
    spec = Path(row['spec'])
    return spec if spec.is_absolute() else CONFIG / 'plugins/node_modules' / NAME


def stage(temp):
    packed = json.loads(command(['npm', 'pack', '--ignore-scripts', '--json', '--pack-destination', str(temp)]))
    entries = packed if isinstance(packed, list) else list(packed.values())
    if len(entries) != 1 or entries[0].get('name') != NAME:
        raise ValueError('npm 没有生成预期的 gpt 降智指纹批检包')
    archive = temp / Path(entries[0]['filename']).name
    release = RELEASES / hashlib.sha256(archive.read_bytes()).hexdigest()[:20]
    if not release.exists():
        with tarfile.open(archive, 'r:gz') as package:
            members = package.getmembers()
            for item in members:
                path = PurePosixPath(item.name)
                if path.parts[:1] != ('package',) or '..' in path.parts or not (item.isfile() or item.isdir()):
                    raise ValueError('插件包中存在无效文件')
            package.extractall(temp, members)
        unpacked = temp / 'package'
        if json.loads((unpacked / 'package.json').read_bytes()).get('name') != NAME:
            raise ValueError('插件包名称不匹配')
        for path in ('boot/index.html', 'boot/boot.js', 'src/index.js', 'web/index.html', 'web/app.js', 'web/style.css'):
            if not (unpacked / path).is_file():
                raise ValueError(f'插件包缺少 {path}')
        unpacked.rename(release)
    return release


def point_to(release, temp):
    if release is None:
        ENTRY.unlink(missing_ok=True)
        return
    for path in ('boot/index.html', 'boot/boot.js'):
        os.utime(release / path, None)
    link = temp / 'next'
    link.symlink_to(release, target_is_directory=True)
    link.replace(ENTRY)


def write_registry(expected, replacement):
    with tempfile.NamedTemporaryFile(dir=REGISTRY.parent, delete=False) as stream:
        temp = Path(stream.name)
        stream.write(replacement or b'')
    try:
        live = REGISTRY.read_bytes() if REGISTRY.is_file() else None
        if live != expected:
            raise ValueError('Magpie 插件注册表在部署期间有并发更改')
        if replacement is None:
            REGISTRY.unlink()
        else:
            temp.replace(REGISTRY)
    finally:
        temp.unlink(missing_ok=True)


def request(port, path, data=None, token=None, *, service=False):
    client = http.client.HTTPConnection('127.0.0.1', port, timeout=3)
    try:
        header = 'X-ModelTrace-Service' if service else 'X-ModelTrace-Page'
        headers = {'Content-Type': 'application/json', header: token} if data is not None else {}
        client.request('GET' if data is None else 'POST', path, body=data, headers=headers)
        response = client.getresponse()
        if response.status != 200:
            raise ValueError(f'批检服务 {path} 返回 HTTP {response.status}')
        return response.read()
    finally:
        client.close()


def runtime(port):
    page = request(port, '/')
    key = re.search(rb'name="modeltrace-page" content="([A-Za-z0-9_-]{43})"', page)
    if not key:
        raise ValueError(f'端口 {port} 上的服务不是 gpt 降智指纹批检')
    token = key[1].decode('ascii')
    state = json.loads(request(port, '/v1/page', b'{"op":"state"}', token))
    if not isinstance(state, dict) or state.get('version') != 1:
        raise ValueError('批检服务未返回有效状态')
    return token, state


def verify_mobile(port):
    path = CONFIG / 'model-trace-batch' / 'mobile-v1.json'
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)) as descriptor:
        info = os.fstat(descriptor.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077 or info.st_size > 512:
            raise ValueError('手机桥接授权文件权限不正确')
        endpoint = json.load(descriptor)
    key = endpoint.get('key')
    if endpoint.get('version') != 1 or endpoint.get('port') != port or not isinstance(key, str) or not re.fullmatch(r'[A-Za-z0-9_-]{43}', key):
        raise ValueError('手机桥接授权文件无效')
    state = json.loads(request(port, '/v1/mobile', b'{"input":{"op":"state"}}', key, service=True))
    if state.get('mobileControls') is not True:
        raise ValueError('批检服务尚未启用手机操作')


def verify_runtime(port, release, previous_token=None, check_scope=False, check_mobile=False):
    expected = {file: (release / 'web' / file).read_bytes() for file in ('app.js', 'style.css')}
    deadline = time.monotonic() + 40
    while time.monotonic() < deadline:
        try:
            key, _ = runtime(port)
            if key != previous_token and all(request(port, '/' + file) == content for file, content in expected.items()):
                if check_scope:
                    scope = json.loads(request(port, '/v1/page', b'{"op":"modelScope"}', key))
                    if not isinstance(scope.get('fixedSol'), bool):
                        raise ValueError('扫描器尚未加载模型范围选项')
                if check_mobile:
                    verify_mobile(port)
                return
        except (OSError, ValueError, http.client.HTTPException):
            pass
        time.sleep(0.5)
    raise ValueError('批检进程未在预期时间提供已部署的页面及接口')


def verify_native(port, pid):
    print(command(['swift', str(NATIVE), str(port), pid]).strip())


def deploy(verify_only, enable_mobile):
    pid = command(['swift', str(NATIVE), '--locate']).strip()
    if not pid.isdecimal():
        raise ValueError('未找到可验收的 Magpie 原生窗口')
    RELEASES.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (RELEASES / '.deploy.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        original = REGISTRY.read_bytes() if REGISTRY.exists() else None
        config = json.loads(original) if original else {'plugins': []}
        row = registration(config)
        port = int(((row or {}).get('options') or {}).get('port', 45676))
        if not 1024 <= port <= 65535:
            raise ValueError('gpt 降智指纹批检的回环端口无效')
        if verify_only:
            if not row:
                raise ValueError('Magpie 尚未启用 gpt 降智指纹批检')
            verify_runtime(port, installed_package(row), check_mobile=enable_mobile)
            verify_native(port, pid)
            return

        old_release = ENTRY.resolve() if ENTRY.is_symlink() else None
        if (ENTRY.exists() or old_release) and (not old_release or old_release.parent != RELEASES.resolve()):
            raise ValueError('固定入口被非发行目录占用')
        migrating = not row or row['spec'] != str(ENTRY)
        enabling = enable_mobile and ((row or {}).get('options') or {}).get('mobileBridge') is not True
        old_package = installed_package(row).resolve() if row else None
        try:
            old_token, state = runtime(port)
        except ConnectionRefusedError:
            old_token, state = None, {}
        with tempfile.TemporaryDirectory(prefix='.stage-', dir=RELEASES) as directory:
            temp = Path(directory)
            release = stage(temp)
            if not migrating and not enabling and old_release == release and old_token:
                verify_runtime(port, release, check_scope=True, check_mobile=enable_mobile)
                verify_native(port, pid)
                print('当前发行包已安装。')
                return
            if state.get('active'):
                raise ValueError('当前有正在运行的批次，结束后再部署可保留本轮结果')
            replacement = None
            point_at_release = False
            try:
                point_to(release, temp)
                point_at_release = True
                if migrating or enabling:
                    if row is None:
                        row = next((item for item in config['plugins'] if item['spec'] == str(ENTRY)), None)
                        if row is None:
                            row = {'spec': str(ENTRY)}
                            config['plugins'].append(row)
                        row.pop('off', None)
                    row['spec'] = str(ENTRY)
                    if enable_mobile:
                        row['options'] = {**(row.get('options') or {}), 'mobileBridge': True}
                    candidate = (json.dumps(config, ensure_ascii=False, indent=2) + '\n').encode()
                    write_registry(original, candidate)
                    replacement = candidate
                else:
                    command(['magpie', 'plugin', 'off', str(ENTRY)])
                    command(['magpie', 'plugin', 'on', str(ENTRY)])
                verify_runtime(port, release, old_token, check_scope=True, check_mobile=enable_mobile)
                verify_native(port, pid)
            except (OSError, ValueError, KeyError, KeyboardInterrupt, subprocess.SubprocessError) as error:
                if not point_at_release:
                    raise
                try:
                    if not ENTRY.is_symlink() or ENTRY.resolve() != release:
                        raise ValueError('固定入口在部署期间有并发更改')
                    point_to(old_release, temp)
                    if replacement is not None:
                        write_registry(replacement, original)
                    elif not migrating:
                        command(['magpie', 'plugin', 'off', str(ENTRY)])
                        command(['magpie', 'plugin', 'on', str(ENTRY)])
                    if old_package and old_token:
                        verify_runtime(port, old_package)
                except (OSError, ValueError, subprocess.SubprocessError) as rollback:
                    raise ValueError(f'{error}。回滚检查失败：{rollback}') from rollback
                raise ValueError(f'{error}。已恢复部署前的本机入口。') from error
        print(f'gpt 降智指纹批检已部署到 {ENTRY}')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--verify', action='store_true', help='仅核对已安装的服务和原生入口')
    parser.add_argument('--enable-mobile-bridge', action='store_true', help='启用并核对已配对手机的检测操作')
    try:
        flags = parser.parse_args()
        deploy(flags.verify, flags.enable_mobile_bridge)
    except (OSError, ValueError, KeyError, subprocess.SubprocessError, tarfile.TarError) as error:
        parser.exit(1, f'本机部署未完成。{error}\n')
