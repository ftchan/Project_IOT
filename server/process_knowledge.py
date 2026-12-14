"""Local character n-gram TF-IDF retrieval. Uploaded material stays on the workstation."""
from collections import Counter
from hashlib import sha256
from io import BytesIO
import json
import math
from pathlib import Path
import re
from unicodedata import normalize
from xml.etree import ElementTree
from zipfile import ZipFile

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, StrictBool
from starlette.concurrency import run_in_threadpool

from .lab_store import lab_db
from .local_access import require_knowledge

router = APIRouter(prefix="/api/v1/lab/knowledge", dependencies=[Depends(require_knowledge)])
BUILTIN = (
    ("胶路连续性复核", "缺胶、断胶或胶路覆盖率偏低时，先对照现场原图、缺口位置和目标胶路，排除反光、遮挡及板框定位偏差。再对照同板型合格样本的喷胶时长与胶宽，复核出胶连续性。"),
    ("胶宽与溢胶复核", "出现溢胶、胶宽超限或区域外粘胶时，对照校正图检查胶路边界和邻近元件。核对同一配方下的胶宽分布、点胶轨迹及喷胶时长，单凭耗时不能判断出胶量。"),
    ("采集质量复核", "图像过曝、反光或模糊时，检查曝光、增益和光源角度，利用焊盘或文字确认对焦，在画面稳定后复拍。图像质量不足时先复核照片。"),
    ("点胶质量对比", "对比两轮质检结果时，先确认板型、检测配方与图像来源一致，再比较覆盖率、最长缺口和喷胶时长。定位差异后通过独立样本复验，避免用两次结果推断批量良率。"),
)


def terms(text):
    normalized = normalize("NFKC", text).lower()
    words = re.findall(r"[a-z0-9_]+|[\u3400-\u9fff]+", normalized)
    result = Counter()
    for word in words:
        if word.isascii() or len(word) == 1:
            result[word] += 1
        else:
            for size in (2, 3):
                result.update(word[i:i+size] for i in range(len(word)-size+1))
    return result


def extract(name, data):
    suffix = Path(name).suffix.lower()
    if suffix not in (".pdf", ".docx", ".txt", ".md"):
        raise HTTPException(415, "支持 PDF、DOCX、Markdown 和 UTF-8 文本。")
    try:
        if suffix == ".pdf":
            from pypdf import PdfReader
            pdf = PdfReader(BytesIO(data))
            if pdf.is_encrypted or len(pdf.pages) > 200:
                raise HTTPException(422, "请选择不加密且不超过 200 页的 PDF。")
            text = "\n".join(page.extract_text() or "" for page in pdf.pages)
        elif suffix == ".docx":
            with ZipFile(BytesIO(data)) as z:
                with z.open("word/document.xml") as stream:
                    raw = stream.read(8_000_001)
                if len(raw) > 8_000_000 or b"<!DOCTYPE" in raw:
                    raise ValueError()
                root = ElementTree.fromstring(raw)
                text = "\n".join("".join(t.text or "" for t in p.iterfind(".//{*}t"))
                                 for p in root.iterfind(".//{*}p"))
        else:
            text = data.decode("utf-8-sig")
    except HTTPException:
        raise
    except ImportError as exc:
        raise HTTPException(503, "请安装 requirements.txt 中的 pypdf 后导入 PDF。") from exc
    except Exception as exc:
        raise HTTPException(422, "无法读取文档，请检查格式或导出为 UTF-8 文本。") from exc
    text = re.sub(r"\s+", " ", text).strip()
    if not text or len(text) > 200_000:
        raise HTTPException(422, "需包含可提取的文字，单份上限 20 万字。扫描件请先识别文字。")
    return text


def ingest(name, data):
    text = extract(name, data)
    digest = sha256(text.encode()).hexdigest()
    parts = [text[i:i+420] for i in range(0, max(1, len(text)-60), 360)]
    encoded = [(i, part, json.dumps(terms(part), ensure_ascii=False)) for i, part in enumerate(parts, 1)]
    with lab_db() as db:
        row = db.execute("INSERT OR IGNORE INTO documents(title,digest) VALUES(?,?)", (name, digest))
        if not row.rowcount:
            raise HTTPException(409, "相同正文已收录。")
        if db.execute("SELECT count(*) FROM chunks").fetchone()[0] + len(parts) > 3000:
            raise HTTPException(413, "知识库已达 3000 个片段，请先移除不再使用的资料。")
        db.executemany("INSERT INTO chunks VALUES(?,?,?,?)", [(row.lastrowid, *r) for r in encoded])
    return {"count": len(parts)}


@router.post("")
async def upload(request: Request, name: str = Query(min_length=1, max_length=120)):
    data = bytearray()
    async for chunk in request.stream():
        if len(data) + len(chunk) > 10 * 1024**2:
            raise HTTPException(413, "文档不能超过 10 MiB。")
        data.extend(chunk)
    return await run_in_threadpool(ingest, name, bytes(data))


@router.get("")
def documents():
    with lab_db() as db:
        rows = db.execute("""SELECT id,title,count(*) AS count FROM documents
            JOIN chunks ON doc=id GROUP BY id ORDER BY id DESC""").fetchall()
    return [dict(r) for r in rows] + [dict(id=-i, title="内置 · "+name, count=1)
                                     for i, (name, _) in enumerate(BUILTIN, 1)]


@router.delete("/{identifier}")
def remove(identifier: int):
    with lab_db() as db:
        db.execute("DELETE FROM chunks WHERE doc=?", (identifier,))
        db.execute("DELETE FROM documents WHERE id=?", (identifier,))
    return {"removed": identifier}


def search(text, limit=3, *, topics=()):
    query = terms(text)
    with lab_db() as db:
        corpus = [(title, part, body, json.loads(raw)) for title, part, body, raw in db.execute(
            "SELECT title,part,text,terms FROM chunks JOIN documents ON doc=id ORDER BY id DESC,part")]
    corpus.extend(("内置 · "+name, 1, body, terms(body)) for name, body in BUILTIN)
    df = Counter(term for *_, vector in corpus for term in vector)
    def weight(key, count):
        return (1 + math.log(count)) * (1 + math.log((1+len(corpus))/(1+df[key])))
    def norm(vector):
        return math.sqrt(sum(weight(k, v)**2 for k, v in vector.items())) or 1
    ranked = []
    qnorm = norm(query)
    for title, part, body, vector in corpus:
        # Automatic lookups must match a process term, not just generic question words.
        if topics and not any(topic in body for topic in topics):
            continue
        keys = query.keys() & vector.keys()
        if not keys:
            continue
        score = sum(weight(k, query[k])*weight(k, vector[k]) for k in keys)/(qnorm*norm(vector))
        ranked.append(dict(title=title, part=part, text=body, score=round(score, 5)))
    return sorted(ranked, key=lambda r: -r["score"])[:limit]


@router.get("/search")
def retrieve(q: str = Query(min_length=1, max_length=1000)):
    return search(q)

class KnowledgeOptions(BaseModel):
    generation: StrictBool


@router.get("/options")
def options():
    with lab_db() as db:
        row = db.execute("SELECT enabled FROM options WHERE key='generation'").fetchone()
    return {"generation": bool(row and row[0])}


@router.put("/options")
def configure(value: KnowledgeOptions):
    with lab_db() as db:
        db.execute("INSERT OR REPLACE INTO options VALUES('generation',?)", (value.generation,))
    return value
