# 第三方声明

本包未捆绑、复制第三方实现或二进制，仅调用公开标准库/CLI/API。

| 上游 | 许可证 | 本包用途/再分发义务 |
| --- | --- | --- |
| Node.js https://nodejs.org/ | MIT 及其随附第三方许可 | 用户运行时；如另行分发需保留官方 LICENSE 与 notices |
| pywinauto https://github.com/pywinauto/pywinauto | BSD-3-Clause | 可选 Windows UIA；另行分发需保留版权、条款、免责声明及不背书条款 |
| Pillow https://python-pillow.github.io/ | MIT-CMU | 可选截图；若另行分发 wheel 保留许可及内嵌图像库声明 |
| comtypes https://github.com/enthought/comtypes | MIT | 可选 COM；另行分发保留许可 |
| pywin32 https://github.com/mhammond/pywin32 | PSF | 可选 Win32；另行分发遵循其 Python Software Foundation 许可 |
| six https://github.com/benjaminp/six | MIT | pywinauto 传递依赖；保留许可 |

未选用 psutil、node-pty、winappCli；它们是清单候选而非本包默认依赖。没有随包提供毛球宿主源码，宿主只读验收的相对接口契约不构成再分发。
