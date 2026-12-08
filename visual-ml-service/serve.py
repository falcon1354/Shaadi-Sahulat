"""
Production entry point for visual-ml-service.

Serves the same Flask `app` with waitress (a production WSGI server) instead of
Flask's built-in development server. Local development can still use
`python app.py`.

Bind address: VISUAL_ML_HOST (default 127.0.0.1; set "::" on Railway so the
private network can reach it). Port 5002 (config.FLASK_PORT).
Threads: WAITRESS_THREADS (default 4).
"""
import os

from waitress import serve

from app import app
from config import FLASK_HOST, FLASK_PORT


def listen_address(host: str, port: int) -> str:
    """
    waitress 'listen' value (space-separated sockets).
    waitress sets IPV6_V6ONLY on IPv6 sockets, so "::" alone would not accept IPv4.
    Railway's private network may resolve service names to IPv6 or IPv4, so "::"
    listens on both "[::]:port" and "0.0.0.0:port". Other IPv6 hosts are bracketed.
    """
    if host == "::":
        return f"[::]:{port} 0.0.0.0:{port}"
    return f"[{host}]:{port}" if ":" in host else f"{host}:{port}"


if __name__ == "__main__":
    from config import storage_info

    st = storage_info()
    line = (f"[storage] {st['root']} (from {st['source']}; "
            f"{'persistent' if st['persistent'] else 'NOT persistent'}, "
            f"{'writable' if st['writable'] else 'NOT writable'})")
    if not st["uploads_allowed"]:
        line += " — uploads will be refused. Attach a Railway Volume and set VISUAL_ML_DATA_ROOT."
    print(line, flush=True)
    if os.environ.get("VISUAL_ML_WARMUP", "true").strip().lower() not in ("0", "false", "no"):
        # Load the model in the background so the first visual search after a deploy is fast.
        # The server starts listening immediately; /health never waits for this.
        import threading

        def _warm_up():
            try:
                from predictor import get_predictor
                get_predictor("cpu")
                print("[warmup] model loaded", flush=True)
            except Exception as exc:  # noqa: BLE001 — search still loads lazily on first use
                print(f"[warmup] skipped: {type(exc).__name__}", flush=True)

        threading.Thread(target=_warm_up, name="model-warmup", daemon=True).start()

    threads = int(os.environ.get("WAITRESS_THREADS", "4"))
    listen = listen_address(FLASK_HOST, FLASK_PORT)
    print(f"[server] visual-ml-service on {listen} (waitress, {threads} threads)", flush=True)
    serve(app, listen=listen, threads=threads)
