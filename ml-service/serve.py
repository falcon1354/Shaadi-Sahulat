"""
Production entry point for ml-service.

Serves the same Flask `app` with waitress (a production WSGI server) instead of
Flask's built-in development server. Local development can still use
`python app.py`.

Keeps app.py's start-up behaviour: if the dataset CSV is missing, generate it
and train the K-Means model before serving.

Bind address: ML_SERVICE_HOST (default 127.0.0.1; set "::" on Railway so the
private network can reach it). Port 5001. Threads: WAITRESS_THREADS (default 4).
"""
import os

from waitress import serve

from app import app, CSV_PATH, generate_dataset, save_dataset, load_and_preprocess, train_kmeans, save_model

PORT = 5001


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
    from storage_paths import storage_info

    st = storage_info()
    print(f"[storage] {st['root']} (from {st['source']}; {'persistent' if st['persistent'] else 'NOT persistent'})"
          + (f" — seeded from bundle: {', '.join(st['seeded'])}" if st["seeded"] else ""), flush=True)
    if not os.path.exists(CSV_PATH):
        print("[init] No dataset found. Generating default dataset (150 records)...", flush=True)
        save_dataset(generate_dataset(150))
        print("[init] Training K-Means model...", flush=True)
        model, scaler, cluster_stats = train_kmeans(load_and_preprocess())
        save_model(model, scaler, cluster_stats)
        print("[init] Setup complete!", flush=True)

    host = os.environ.get("ML_SERVICE_HOST", "127.0.0.1")
    threads = int(os.environ.get("WAITRESS_THREADS", "4"))
    listen = listen_address(host, PORT)
    print(f"[server] ml-service on {listen} (waitress, {threads} threads)", flush=True)
    serve(app, listen=listen, threads=threads)
