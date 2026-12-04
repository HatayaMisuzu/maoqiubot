# 第三方声明

本包自有代码、Skill 和测试采用根目录 MIT License。没有复制或再分发毛球宿主源码；仅以指定提交的公开契约为只读开发参考。测试样例由本包脚本和格式库真实生成。

Python 环境、wheel、CLI、模型、字体均不放入 ZIP。使用者按 `requirements.lock` 自行安装的第三方软件保留原作者权利与其 wheel 内 LICENSE/NOTICE：

| 组件 | 许可证与上游 |
| --- | --- |
| pypdf | BSD-3-Clause — https://github.com/py-pdf/pypdf/blob/main/LICENSE |
| python-docx | MIT — https://github.com/python-openxml/python-docx/blob/master/LICENSE |
| openpyxl | MIT — https://openpyxl.readthedocs.io/ |
| python-pptx | MIT — https://github.com/scanny/python-pptx/blob/master/LICENSE |
| lxml | BSD-3-Clause，包含 libxml2/libxslt 等声明 — https://lxml.de/intro.html#license |
| Pillow | MIT-CMU，包含可选原生图像库声明 — https://github.com/python-pillow/Pillow/blob/main/LICENSE |
| XlsxWriter | BSD-2-Clause — https://github.com/jmcnamara/XlsxWriter/blob/main/LICENSE.txt |
| typing_extensions | PSF-2.0 — https://github.com/python/typing_extensions/blob/main/LICENSE |
| et_xmlfile | MIT — https://foss.heptapod.net/openpyxl/et_xmlfile |

若后续再分发这些 wheel，必须携带原始许可/版权和 wheel 内第三方通知；不能用本包 MIT License 覆盖原生组件。LibreOffice、Poppler、Pandoc、MarkItDown 与 Tesseract 都是外部可选程序，不随包分发。GPL/LGPL/MPL 二进制再分发可能产生对应源码、修改声明及其他义务，应对实际发行物逐项履行；本包仅通过 subprocess 调用已由所有者安装的程序。

本次未验证所有上游 license 链接当前分支内容；精确版本的实际 PyPI 许可元数据和文件摘要保存在 `evidence/`，供后续发行审查。
