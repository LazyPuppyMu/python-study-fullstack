from __future__ import annotations

import io
from pathlib import Path

from docx import Document as DocxDocument
from pypdf import PdfReader

MAX_DOC_BYTES = 5 * 1024 * 1024  # 5 MB
MAX_EXTRACTED_CHARS = 80_000


def extract_document_text(filename: str, raw_bytes: bytes) -> tuple[str, str]:
    """提取上传教学资料的纯文本内容，返回 (filetype, text)。"""
    if len(raw_bytes) > MAX_DOC_BYTES:
        raise ValueError("上传文件不能超过 5 MB")

    suffix = Path(filename or "doc.txt").suffix.lower().lstrip(".") or "txt"
    text = ""

    if suffix in {"txt", "md", "markdown", "py", "json", "csv"}:
        for enc in ("utf-8", "utf-8-sig", "gb18030"):
            try:
                text = raw_bytes.decode(enc)
                break
            except UnicodeDecodeError:
                continue
        if not text:
            text = raw_bytes.decode("utf-8", errors="replace")
    elif suffix == "pdf":
        reader = PdfReader(io.BytesIO(raw_bytes))
        pages = [page.extract_text() or "" for page in reader.pages[:80]]
        text = "\n\n".join(p.strip() for p in pages if p.strip())
    elif suffix == "docx":
        doc = DocxDocument(io.BytesIO(raw_bytes))
        paras = [p.text.strip() for p in doc.paragraphs if p.text and p.text.strip()]
        text = "\n".join(paras)
    else:
        raise ValueError(f"暂不支持 .{suffix} 格式，请上传 .md / .txt / .py / .pdf / .docx 资料")

    cleaned = text.strip()[:MAX_EXTRACTED_CHARS]
    if not cleaned:
        cleaned = f"（文档 {filename} 未提取到可检索正文）"
    return suffix, cleaned
