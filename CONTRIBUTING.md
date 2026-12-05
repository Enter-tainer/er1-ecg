# 贡献指南

## 在提 PR 之前

本地跑一遍 CI 会跑的东西（见 [README §验证](README.md#验证)）：

```powershell
cargo test --release --manifest-path rust/Cargo.toml
pnpm --dir cf/web typecheck; pnpm --dir cf/web build
pnpm --dir cf/worker test:auth; pnpm --dir cf/worker typecheck
```

CI 是硬门禁，`verify` 全绿才合。

## 绝对不要提交的东西

这个项目处理的是**健康数据**，有几条红线比代码风格重要得多：

1. **任何真实心电记录。** 不要提交 `.dat` / `.ecgl0` / `.parquet` / 波形截图 /
   RR 间期导出 / 崩溃日志。`data/`、`inbox/`、`out/`、`extract/`、`lab/` 已在
   `.gitignore` 里，不要用 `git add -f` 绕过。
2. **任何第三方凭据。** 包括但不限于云厂商 AK/SK、Access token、Cookie、私有 API 的
   签名材料。即使是在某个 APK 里"公开可见"的也不行 —— 那不是你的密钥，
   公开传播可能构成帮助未授权访问。
3. **从他人 App/固件里抽出来的资产。** 反编译产物、内嵌 `.proto`、图片、字体、
   资源文件都属于他人的版权作品。协议**事实**（帧格式、命令码、字段语义）
   可以写进文档，**文件本身**不行。
4. **个人信息。** 机器绝对路径、内网 IP、主机名、团队域名、数据库 ID
   一律用占位符（参见 `cf/worker/wrangler.toml`）。

## 提交信息

Conventional Commits，中英文都行，用来生成变更说明：

```
feat(web): 周视图支持 60 天基线切换
fix(worker): 修复 Range 请求尾字节越界
docs(protocol): 补充 0xF2 续传的 offset 语义
```

范围（`scope`）用目录或模块名：`rust`、`worker`、`web`、`ios`、`bridge`、`er1lib`、`webble`、`docs`。

## 代码风格

* **Rust**：`cargo fmt` + `cargo clippy`；新逻辑要有测试，`golden` 类改动必须说明为什么。
* **TypeScript**：`pnpm typecheck` 必须过。UI 里**禁止**用原生 `<select>` 选指标/窗口，
  统一用 `cf/web/src/segmented.ts` 的分段按钮组 —— CI 会拦。
* **Python**：`er1lib/` 与 `nk2/` 是脚本集合，不做打包安装；新增依赖写进 `pyproject.toml`。
* **注释**：解释"为什么"而不是"做了什么"。踩过的坑写清楚条件和后果，这是本仓库最有价值的资产。

## 报告问题

* **功能缺陷 / 建议** → 开 issue，附最小复现。
* **安全或隐私问题** → **不要开公开 issue**，走 [SECURITY.md](SECURITY.md)。

## 关于逆向工程

本项目包含对自己所购设备的互操作分析。贡献相关内容时请守住这条线：

* ✅ 协议格式、帧结构、命令语义、文件格式 —— 这是互操作性所必需的事实。
* ❌ 对方 App/固件的反编译代码、资源、内嵌 schema 文件 —— 这是版权作品。
* ❌ 任何会触碰**他人**账号或数据的操作。只分析你自己的设备和自己的数据。

## 许可证

提交即表示你同意以 [MIT](LICENSE) 授权你的贡献。
