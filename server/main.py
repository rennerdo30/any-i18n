import json
import logging
import time
from contextlib import asynccontextmanager
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from server.db import init_db, get_cached_batch, set_cached_batch, get_stats, get_languages
from server.translator import summarize_text, translate_batch, translate_batch_generator
from server.config import LLM_BACKEND

log = logging.getLogger(__name__)

@asynccontextmanager
async def lifespan(_app):
    init_db()
    log.info("Translation server started (backend=%s)", LLM_BACKEND)
    yield


app = FastAPI(lifespan=lifespan, title="any-i18n Translation Server")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


class TranslateRequest(BaseModel):
    keys: dict[str, str]  # { translation_key: source_text }
    language: str
    domain: str = ""


class SummaryRequest(BaseModel):
    text: str = Field(min_length=1, max_length=14000)
    title: str = Field(default="", max_length=500)
    language: str = Field(min_length=1, max_length=100)
    final: bool = True


@app.post("/api/summarize")
def summarize(req: SummaryRequest):
    try:
        text = summarize_text(req.text, req.title, req.language, req.final)
    except Exception as error:
        status = getattr(error, "status_code", None)
        code = getattr(error, "code", None)
        if code in ("context_length_exceeded", "context_window_exceeded") or status == 413:
            raise HTTPException(413, "The provider rejected the input length.") from error
        if status == 429:
            raise HTTPException(429, "The provider rate limit or quota was reached. Check the provider account or try again later.") from error
        if status in (401, 403):
            raise HTTPException(status, "The provider refused access. Check the server credentials.") from error
        log.warning("Summary provider failed (%s)", type(error).__name__)
        raise HTTPException(502, "The configured provider could not complete the summary.") from error
    if not text or not text.strip():
        raise HTTPException(502, "The configured provider returned an empty summary.")
    return {"summary": text}


@app.middleware("http")
async def log_requests(request: Request, call_next):
    start = time.time()
    response = await call_next(request)
    ms = (time.time() - start) * 1000
    log.info("%s %s %d (%.0fms)", request.method, request.url.path, response.status_code, ms)
    return response


@app.post("/api/translate")
def translate(req: TranslateRequest):
    log.info("Translate request: domain=%s lang=%s keys=%d", req.domain, req.language, len(req.keys))

    key_to_text = req.keys
    all_hashes = list(key_to_text.keys())

    # Check cache
    cached = get_cached_batch(all_hashes, req.language)
    log.info("Cache: %d hits / %d total", len(cached), len(all_hashes))

    # Determine uncached keys
    uncached_keys = {k: v for k, v in key_to_text.items() if k not in cached}

    translated = {}
    if uncached_keys:
        # Cache each batch incrementally so partial progress is saved on failure
        def on_batch_done(source_chunk, result_chunk):
            entries = []
            for key, source_text in source_chunk.items():
                if key in result_chunk:
                    entries.append((source_text, key, result_chunk[key]))
            set_cached_batch(entries, req.language)
            log.info("Cached batch: %d translations", len(entries))

        try:
            translated = translate_batch(uncached_keys, req.language, on_batch_done=on_batch_done)
        except Exception as e:
            log.error("Translation failed: %s", e)
            # Return whatever we have so far (cached + any batches that succeeded)
            partial = {**cached, **translated}
            return {"translations": partial, "cached": len(cached), "translated": len(translated), "error": str(e)}

    # Merge cached + newly translated
    result = {}
    for key in all_hashes:
        if key in cached:
            result[key] = cached[key]
        elif key in translated:
            result[key] = translated[key]

    return {
        "translations": result,
        "cached": len(cached),
        "translated": len(translated),
    }


@app.post("/api/translate/stream")
def translate_stream(req: TranslateRequest):
    log.info("Stream translate request: domain=%s lang=%s keys=%d", req.domain, req.language, len(req.keys))

    key_to_text = req.keys
    all_hashes = list(key_to_text.keys())

    # Check cache
    cached = get_cached_batch(all_hashes, req.language)
    log.info("Cache: %d hits / %d total", len(cached), len(all_hashes))

    # Determine uncached keys
    uncached_keys = {k: v for k, v in key_to_text.items() if k not in cached}

    def event_stream():
        # Send cached translations immediately
        if cached:
            yield "event: cached\ndata: " + json.dumps({"translations": cached, "cached": len(cached)}) + "\n\n"

        translated_count = 0
        errors = []

        if uncached_keys:
            for item in translate_batch_generator(uncached_keys, req.language):
                if item[0] == 'error':
                    _, batch_num, batch_total, error_msg = item
                    errors.append(error_msg)
                    yield "event: error\ndata: " + json.dumps({"error": error_msg, "batch": batch_num, "batchTotal": batch_total}) + "\n\n"
                else:
                    batch_num, batch_total, source_chunk, result_chunk = item

                    # Cache this batch
                    entries = []
                    for key, source_text in source_chunk.items():
                        if key in result_chunk:
                            entries.append((source_text, key, result_chunk[key]))
                    set_cached_batch(entries, req.language)
                    log.info("Cached batch: %d translations", len(entries))

                    translated_count += len(result_chunk)
                    yield "event: batch\ndata: " + json.dumps({"translations": result_chunk, "batch": batch_num, "batchTotal": batch_total}) + "\n\n"

        # Final done event
        yield "event: done\ndata: " + json.dumps({"cached": len(cached), "translated": translated_count, "total": len(all_hashes)}) + "\n\n"

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"}
    )


@app.get("/api/languages")
def languages():
    return {"languages": get_languages()}


@app.get("/api/stats")
def stats():
    return get_stats()


@app.get("/api/health")
def health():
    return {"status": "ok", "backend": LLM_BACKEND}
