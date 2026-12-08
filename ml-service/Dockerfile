FROM python:3.11-slim
ENV PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1
WORKDIR /app
# Same pinned pip as visual-ml-service, for reproducible builds.
RUN pip install pip==25.1.1
COPY requirements.txt .
RUN pip install -r requirements.txt
COPY . .
# Port 5001 is fixed in app.py. Set ML_SERVICE_HOST=:: in Railway so the private network can reach it.
EXPOSE 5001
# serve.py runs the Flask app under waitress (production WSGI server); `python app.py` is for local dev.
CMD ["python", "serve.py"]
