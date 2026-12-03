FROM python:3.11-slim
ENV PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1
WORKDIR /app
# Pinned modern pip first: old pip (e.g. 23.1) rejects the typing_extensions 4.16 wheel
# ("inconsistent Name") and then fails building it from source, because the PyTorch
# CPU index below does not host its build backend (flit_core).
RUN pip install pip==25.1.1
# CPU-only PyTorch keeps the image far smaller than the default CUDA wheels.
# Versions must match requirements.txt (verified with models/fine_tuned_efficientnet_b0.pth).
RUN pip install torch==2.7.0 torchvision==0.22.0 --index-url https://download.pytorch.org/whl/cpu
COPY requirements.txt .
RUN pip install -r requirements.txt
COPY . .
# Port 5002 is fixed in config.py. Set VISUAL_ML_HOST=:: in Railway so the private network can reach it.
EXPOSE 5002
# serve.py runs the Flask app under waitress (production WSGI server); `python app.py` is for local dev.
CMD ["python", "serve.py"]
