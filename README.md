# 基于 ESP32 的多端协同智能穿戴系统 (v2.0)

> 本分支 (`feat/v2-multi-end-upgrade`) 是在冻结留档 `main` 分支（v1.0 原版）基础上，面向毕业设计《**基于 ESP32 的多端协同智能穿戴系统设计与实现**》打造的全栈升级版本：**四端双网 · 自研平台 · 三硬件节点 · 端云 AI 闭环**。

## 2.0 系统全景架构

- **端 1 · 无线体征感知手环（`c3-sensor/` + 定制 PCB）**：ESP32-C3 SuperMini 降频 80MHz 运行，`GPIO5/6` 挂载 BME280 + MAX30102（15s 无佩戴自动降流）+ LTR390；搭配 `TP4056` 充放电保护、开关与 `100kΩ+100kΩ` 分压电量回传（`bat`），BLE 每 2 秒广播上报。
- **端 2 · 智能交互主控手表（`firmware/` — TTGO T-Watch V3）**：解锁 `8MB PSRAM`、`PCF8563` 硬件 RTC、`"TWatch-Setup"` 手机网页配网、`BMA423 ±4g` 三段式跌倒状态机（10 秒防误触倒计时）、LittleFS 180 条断网离线队列续传、三级省电模式、防撞色表盘叠加，并全面唤醒 **MAX98357A 扬声器、SPM1423 PDM 麦克风、GPIO13 38kHz 红外发射与手机 BLE 直连 GATT 服务**。
- **端 3 · 桌面声光监护接警基站（`station-firmware/` + 定制 PCB）**：独立第 3 个 ESP32 硬件节点，配备 0.96 寸 SSD1306 状态屏、红绿告警状态灯、有源蜂鸣器与 `GPIO14` 物理一键接警按钮，收到手环异常/跌倒 SOS 立即声光报警，按下实体键立刻消音并反向通知手表解除警报。
- **自研物联网协同平台 + PC Web 实时数字监护大屏（`iot-server/`）**：Node.js 原生零第三方运维依赖（内嵌 `Aedes` MQTT Broker + HTTP REST + WebSocket + `node:sqlite` + 端云 AI 中文 NLU 网关 + 四端仿真模拟器），双击 [`start-v2-demo.bat`](./start-v2-demo.bat) 即可零硬件跑通完整闭环演示。
- **端 4 · 微信小程序 2.0（`miniprogram/`）**：支持 **WiFi 协同平台** 与 **户外 BLE 直连 `TWatch-V3`** 双模一键切换，提供实时仪表盘、AI 7 日健康日报、一键闭环接警、阈值滑块同步、多端协同闹钟、红外/找表与防撞色壁纸预览下发。
- **硬件工程与论文实验包（`hardware-pcb/` + `tools/` + `docs/`）**：包含参数化 2 层 PCB 嘉立创免费打样 Gerber 自动生成脚本、系统原理图/版图 SVG、自动化论文实验基准报告生成器与答辩零翻车手册。

## 快速体验（无需任何硬件）

1. 在 Windows 上直接双击 [`start-v2-demo.bat`](./start-v2-demo.bat) 启动本地自研平台与虚拟四端设备仿真器。
2. 浏览器访问 `http://localhost:3000` 打开 **PC Web 实时数字监护大屏**，点击顶部红色/绿色仿真按钮体验「跌倒 SOS → 基站声光报警 → 实体键确认消音 → 回传手表闭环」与 AI 语音控表。

## 仓库目录结构

```text
├── firmware/          # T-Watch V3 主控手表固件（Stage 2/3/4 + BLE GATT）
├── c3-sensor/         # ESP32-C3 传感器手环固件（低功耗 + 电池分压监测）
├── station-firmware/  # ESP32 桌面声光监护接警基站固件（第 3 硬件端）
├── iot-server/        # 自研协同中枢（MQTT Broker + SQLite + AI 网关 + Web 大屏 + 测试）
├── miniprogram/       # 微信小程序 2.0（WiFi/BLE 双模协同 + AI 健康日报 + 控制中心）
├── hardware-pcb/      # 参数化 2.54mm 大孔定制 PCB 生成器与嘉立创 Gerber 输出包
├── tools/             # 论文实验自动化测试脚本（run-thesis-benchmarks.js）
├── start-v2-demo.bat  # Windows 答辩一键启动器
└── docs/
    ├── V2-升级总方案与分步路线图.md       # 总架构与 6 阶段实施明细
    ├── 答辩演示零翻车操作手册.md         # 零基础答辩台词与评委 8 问应答
    ├── 毕业论文实验测试数据与图表素材.md  # 实测延迟/丢包/跌倒混淆矩阵/功耗/Mermaid图
    └── thesis-assets/                   # SVG 原理图与双板 1:1 PCB 版图矢量图
```

## 原版 v1.0 实拍效果图留档

> 以下为 `main` 分支原有实拍留档，升级后新界面待拿到硬件后可补充 2.0 实拍对照写入论文：

| 1 | 2 | 3 | 4 |
| --- | --- | --- | --- |
| <img src="项目成果/1.jpg" width="220" alt="1"/> | <img src="项目成果/2.jpg" width="220" alt="2"/> | <img src="项目成果/3.jpg" width="220" alt="3"/> | <img src="项目成果/4.jpg" width="220" alt="4"/> |
| <img src="项目成果/5.jpg" width="220" alt="5"/> | <img src="项目成果/6.jpg" width="220" alt="6"/> | <img src="项目成果/7.jpg" width="220" alt="7"/> | <img src="项目成果/8.jpg" width="220" alt="8"/> |
| <img src="项目成果/9.jpg" width="220" alt="9"/> | <img src="项目成果/10.jpg" width="220" alt="10"/> | <img src="项目成果/11.jpg" width="220" alt="11"/> | <img src="项目成果/12.jpg" width="220" alt="12"/> |
| <img src="项目成果/13.jpg" width="220" alt="13"/> | <img src="项目成果/14.jpg" width="220" alt="14"/> | <img src="项目成果/15.jpg" width="220" alt="15"/> | <img src="项目成果/16.jpg" width="220" alt="16"/> |
| <img src="项目成果/17.jpg" width="220" alt="17"/> | <img src="项目成果/18.jpg" width="220" alt="18"/> | <img src="项目成果/19.jpg" width="220" alt="19"/> | <img src="项目成果/20.jpg" width="220" alt="20"/> |
| <img src="项目成果/21.jpg" width="220" alt="21"/> | <img src="项目成果/22.jpg" width="220" alt="22"/> | <img src="项目成果/23.jpg" width="220" alt="23"/> | <img src="项目成果/24.png" width="220" alt="24"/> |
| <img src="项目成果/25.png" width="220" alt="25"/> | <img src="项目成果/26.png" width="220" alt="26"/> | <img src="项目成果/27.png" width="220" alt="27"/> | <img src="项目成果/28.png" width="220" alt="28"/> |
| <img src="项目成果/29.png" width="220" alt="29"/> | <img src="项目成果/30.png" width="220" alt="30"/> | <img src="项目成果/31.png" width="220" alt="31"/> | <img src="项目成果/32.png" width="220" alt="32"/> |
| <img src="项目成果/33.png" width="220" alt="33"/> | <img src="项目成果/34.png" width="220" alt="34"/> | | |

## License

MIT © qiezixin-peng
