# gpt 降智指纹批检

仅检测 Magpie 已有官方 ChatGPT 订阅账号的 GPT 模型输出指纹。每组请求固定账号和模型，在本机核对网关路由后，用 ModelTrace 指纹库进行比对。

## 安装与使用

1. 运行 `magpie plugin add github:dwy124610/model-trace-batch`，再打开「插件 → gpt 降智指纹批检」。需要支持账号定向与路由查询的 Magpie，最低验证目标为 0.1.5764。
2. 在「检测账号」列表勾选一个或多个账号，默认全选官方 ChatGPT 订阅，包含已停用或已屏蔽账号。停用账号仍可检测和复测，结果与屏蔽状态分开显示；检测不会自动启用账号，确认恢复后可手动恢复。选择验证模型，再点「开始检测」，无需选择供应商。账号全部取消勾选时不会发起检测。页面显示预估请求量以及检测中、已处理和排队项目。不同账号可并行检测，每个账号同时执行一个模型。每组首测最多发 3 条挑战，疑似差异可能追加复测。
3. 在最近 10 个批次中查看结果。选择「待复核」项目并点「二次校验」后，选中的账号与模型会在新批次中追跑，原批次保留初次证据。对符合条件的「建议屏蔽」项目可停用账号，其所有模型暂停参与正常路由。「已屏蔽账号」提供恢复入口。

官方 ChatGPT 巡检使用同一份账号和模型选择。点击「保存巡检设置」后，刷新页面及手机检测均沿用已保存的选择；全选也包含之后新增的账号，不按启停状态过滤。填写北京时间的数字五字段 Cron 并保存后，Magpie 会自动检查选中的订阅账号。例如 `0 8,12,18 * * *` 表示每天 08:00、12:00、18:00，留空仅手动运行。直接点击「开始检测」，即可立即检查当前勾选的范围。Magpie 恢复运行后补最近一个漏跑时段。

## 从源码部署到本机 Mac

打开 Magpie，在仓库根目录运行：

```sh
python3 scripts/install-local-plugin.py
python3 scripts/install-local-plugin.py --verify
```

第一条命令打包并更新本机插件，原注册迁入 `~/.local/share/magpie-plugin-releases/magpie-plugin-model-trace-batch/current`，沿用原有选项和巡检记录。它会检查加载的页面和接口，在原生侧栏打开两次并处理「重试」，部署失败时恢复原入口。第二条命令适合页面报错时复检现有安装。运行脚本的终端需要 macOS 辅助功能权限，更新前请结束正在跑的批次。

## 账号启停权限

检测使用已运行的本机 Magpie 网关。启停需要一个在 Magpie 中授予「管理 Magpie · 仅本机」权限的网关键。将它存入 Magpie 配置目录下 `model-trace-batch/admin-key`（当前用户拥有，权限 `0600`），也可由启动服务的环境提供 `MAGPIE_MODEL_TRACE_ADMIN_KEY`。重新启动插件宿主后生效。支持订阅账号的原生状态回读；旧版已屏蔽账号仍可恢复。

## 本机数据

模型挑战会发给官方 ChatGPT 订阅，并计入账号的用量。网关标记支持低推理档位的型号使用该档位进行探测。插件数据保存在 Magpie 配置目录的 `model-trace-batch` 私有目录，包含最近 30 天的批次、脱敏标识和评分，以及可恢复的屏蔽记录。桌面页从当前账号目录匹配完整登录账号。供应商凭证仍由 Magpie 持有。手机桥接只连接本机并验证单独的访问令牌。请求和回答正文在打分后释放。

指纹结果表示与参考样本的相似度。不同推理设置和网关处理可能影响判定，`gpt-6.1-sol` 与 `gpt-6-astra` 之间的差异会进入待复核。参考库固定随包交付，具体来源与校验和值见 [provenance.json](vendor/provenance.json)。沿用 [ModelTrace 的 MIT 授权](vendor/LICENSE.ModelTrace)。

## 开发

`bun test` 包含参考库校验、路由证明、并发批次、定时补跑和本机接口权限检查。将 `MODEL_TRACE_MAGPIE_TEST_BIN` 指向 Magpie 可执行文件后，`bun test/native-smoke.mjs` 可用隔离宿主验证网关定向命中、停用和恢复，以及插件排除非 ChatGPT 账号。本机页面使用 `POST /v1/page`，其中 `inspection` 读取或保存 Cron、模型与账号选择，`rerun` 使用 `runId` 和 `rowIds` 生成复核批次。配对桥接使用独立授权的 `POST /v1/mobile`。手动检测、复核和定时巡检仅针对官方 ChatGPT 订阅；`preview` 和 `start` 指定其他供应商时返回 `invalid_selection`。旧历史仍可读取，旧屏蔽记录仍可恢复。社区版的旧摘要接口返回 `available: false`。
