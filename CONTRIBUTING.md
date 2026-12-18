# 参与贡献

## 开发环境

- Windows 10 / 11 x64
- Rust `stable-x86_64-pc-windows-gnu`（见 `desktop/rust-toolchain.toml`）
- MinGW-w64：`x86_64-w64-mingw32-gcc` 与 `x86_64-w64-mingw32-ar` 在 `PATH` 中
- Node.js 22+、Python 3.10+

> 工程路径请用纯 ASCII；MinGW 的 `windres` / `dlltool` 读不了中文路径。

## 提交前

```powershell
python tools\verify.py          # 全量闸门：前端 + Rust + 单测（与 CI 相同）
```

- 界面 / 窗口 / 播放类改动无法自动验证，请在 PR 里如实写「已真机确认」或「待真机」。
- 一次 PR 只做一个主题；不要顺手重构、不要堆补丁层、不要提交构建产物与个人数据。
- 前端改动后确认新增的 JS / CSS 已在 `index.html` / `style.css` 登记。

## 提交信息

沿用现有风格：`fix(scope): 摘要` / `feat(scope): 摘要` / `docs(scope): 摘要`。
