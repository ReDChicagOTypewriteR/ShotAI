# 安装与部署指南

## 下载

正式发布后可从 [GitHub Releases](https://github.com/ReDChicagOTypewriteR/ShotAI/releases) 下载对应平台的安装包；下表是当前源码构建使用的文件名，不代表这些文件已上传。安装包不包含模型权重。

| 平台 | 1.4.1 安装包 |
| --- | --- |
| Windows 10/11 x86_64 | `ShotAI-1.4.1-Windows-x64-Ollama-CUDA12-Setup.exe` |
| Ubuntu 22.04 LTS x86_64 | `ShotAI-1.4.1-Ubuntu-22.04-x86_64-Ollama-CUDA12.deb` / `.AppImage` |

## Windows 安装

1. 双击 Windows EXE 安装包；
2. 按向导完成安装；
3. 从桌面或开始菜单启动 ShotAI；
4. 在主机的“模型管理”中导入模型；
5. 将界面显示的 `http://主机IPv4地址:9090` 提供给可信局域网使用者。

Windows 安装包包含 Ollama CUDA 12，不包含模型权重或图片运行组件。关闭主窗口后，ShotAI 默认继续在托盘运行；需要停止局域网服务时，请从托盘完全退出。

## Ubuntu 22.04 离线安装

将 DEB 复制到 Ubuntu 主机，在文件所在目录打开终端：

```bash
sudo dpkg -i ShotAI-1.4.1-Ubuntu-22.04-x86_64-Ollama-CUDA12.deb
shotai
```

也可以右键 DEB 并选择系统的软件安装工具。若双击进入压缩包或没有反应，使用上面的 `dpkg` 方式。

Ubuntu 安装包包含独立 Ollama 及 CUDA 12 运行库，排除 CUDA 13 和 Vulkan，不包含图片运行组件、模型权重或 NVIDIA 驱动。需要 GPU 推理时，应先安装与显卡匹配的 NVIDIA 驱动，并确认：

```bash
nvidia-smi
```

主机“模型管理”提供“检测加载”和“运行体检”，体检记录为运行日志目录中的 `model-health.jsonl`。桌面客户端优先将日志写入桌面 `ShotAI-logs`，不可写时回退到数据目录 `logs`。体检区分模型已安装、实际驻留、CPU / GPU 混合和短推理失败；运行库配置不是 CUDA 实际加载证明。

最多接纳五个客户端；每个客户端最多一条运行、一条等待，轮流调度。并发根据模型大小、上下文和可用显存 / 内存保守估算，未知模型按单任务处理。图片生成 / 修改独占推理时段，并在开始前释放 Ollama 驻留模型。图片服务自身可能保留权重显存，后续聊天仍可能发生 CPU 回退；请以体检和实机监控为准。

升级保留已有 `lan.config.json`。旧配置的 `concurrency.maxParallelInferences: 2` 仍是上限；新安装默认上限为 5，而不是始终并行 5 条。调整该值后需完全退出并重启 ShotAI。额度估算控制的是 ShotAI 请求放行；Ollama 的内部并行槽与缓存分配仍受启动配置限制，不能等同于精确的显存预测或 V100 性能保证。

在 Windows 或 Ubuntu x86_64 主机的桌面窗口打开「设置 → 图片能力 → 导入图片能力」，选择已解压的离线目录。完整目录使用同平台 ShotAI 图片扩展的结构，保留根部 `manifest.json` 和 `runtime/image/`，将同一变体的模型权重放在 `models/` 下。FLUX.2 Klein 流水线需要生成权重、配套的 Qwen 编码器和 VAE。已有兼容引擎时，直接选择模型文件夹即可复用。

导入在主机上读取本地目录，不需要联网。ShotAI 检查组件与硬盘空间，校验受支持的扩展二进制，并试生成一张图片。通过后才切换到新模型。失败详情写入运行日志目录的 `desktop.log` 和 `image-runtime.log`。GPU 状态依据图片进程占用的显存报告，未观测到 GPU 使用会显示「尚未确认 GPU 加速」。原先手动安装的图片组件仍可使用。

## 显卡分配与多人使用

1.4.1 可在主机的“设置 → 模型运行方式”中选择自动分配、多卡分担同一模型、每卡一个实例，并设置每实例并行上限。保存后从托盘完全退出并重启生效。逐卡模式默认从单请求开始，适合多人使用；跨卡模式是否加快单次回答需要实测。

也可在数据目录的 `lan.config.json` 中配置：

```json
{
  "ollamaRuntime": {
    "mode": "single",
    "parallelPerInstance": 2
  }
}
```

默认 `single` 启动一个实例，由 Ollama 决定模型放在哪张卡以及是否跨卡拆分。`parallelPerInstance` 是允许的并行上限，ShotAI 仍会根据运行组件版本、模型和实际资源进一步限制。

需要两张卡各运行一个独立实例时，改为 `"mode": "per-gpu"`。可用 `"gpuIds": ["GPU-实际UUID", "GPU-另一个实际UUID"]` 指定显卡；省略时使用当前进程可见的 NVIDIA 显卡。UUID 可通过 `nvidia-smi --query-gpu=uuid,index --format=csv` 查询。每个实例绑定一张卡，共用同一份模型文件，载入后分别占用显存；模型必须能在单卡资源内运行。较大模型需要跨卡时应保留 `single`。切换前结束任务，并从托盘完全退出后重启。

监控按卡显示利用率、显存及计算进程，同时列出各实例的在线与模型驻留状态。Windows 驱动未提供进程显存时显示未知；未绑定显卡的实例标为“显卡由运行时自动分配”。实例绑定配置与 CUDA 实际加载是不同证据，仍需结合运行体检及原始日志核对。

系统能够读取进程父子关系时，会把 GPU 计算进程关联到 ShotAI 实例，并显示观察到的单卡或跨卡占用。无法确认归属时不把进程标记为 ShotAI；外部系统服务的显存不会作为自有实例可回收显存。

桌面 `ShotAI-logs` 中的 `tasks.jsonl` 记录构建、操作、任务阶段和终态，设置页也显示构建编号。`MODEL_OUTPUT_COMPLETED` 表示运行时收到完成标记，`file-validated` 表示浏览器执行了本地文件检查；PDF 当前检查页面结构和生成计划，不代表已完成视觉校对。停止请求后的连接关闭也不等于已经确认 GPU 计算停止。运行日志按大小轮转，保留当前文件及最多三份旧日志。

## 第一次启动

1. 在主机启动 ShotAI；
2. 打开“模型管理”并导入聊天、视觉、Embedding 或图片模型；
3. 完成一次对话，确认模型能够实际加载；
4. 需要 GPU 时，在主机监控中确认显存占用和 GPU 推理状态；
5. 从另一台局域网设备打开 `http://主机IPv4地址:9090`。

默认最多接纳五个活跃客户端，实际并行数量按资源保守估算。管理员可在数据目录的 `lan.config.json` 中调整上限，修改后需要完全退出并重新启动 ShotAI。

## 数据与日志

### Windows

模型、配置和日志位于 ShotAI 用户数据目录。程序升级和普通卸载默认保留这些数据。

### Ubuntu

```text
~/.config/ShotAI/data/
├── models/
├── runtime/
└── logs/
```

模型导入失败时，还可查看桌面的 `ShotAI-model-import.log` 或 `ShotAI-logs/`。

## 更新与卸载

- 更新：退出 ShotAI 后安装新版本，默认沿用原数据目录；
- Windows 卸载：使用系统“已安装的应用”；
- Ubuntu 卸载：执行 `sudo dpkg -r shotai`；
- 删除模型和配置：请先备份，再通过 ShotAI 设置或手动处理用户数据目录。

## 局域网与安全

- ShotAI 默认通过 `9090` 提供局域网入口；
- 防火墙只应允许可信内网访问该端口；
- Ollama 和图片运行组件应继续只监听本机；
- 不要把 ShotAI 服务直接暴露到公网；
- 修改端口、并发或监控配置后，需要完全重启 ShotAI。

安装或运行异常见[常见问题](FAQ.md)，模型兼容范围见[支持的模型与厂商](SUPPORTED_MODELS.md)。

## 双平台构建

源码统一维护，平台运行组件与安装器分别打包：

```bash
npm run release:windows
npm run release:ubuntu
npm run release:image:windows
npm run release:image:ubuntu
```

发布前可运行 `npm run check:release`。需要顺序生成两套安装包和可选图片扩展时使用 `npm run release:all`。Windows 产物只写入
`release/windows`，Ubuntu 产物只写入 `release/ubuntu`。
