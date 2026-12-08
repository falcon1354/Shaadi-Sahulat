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
# model.py builds EfficientNet-B0 with ImageNet weights before loading the fine-tuned
# file, so bake those weights into the image: the container then loads the model with
# no internet access and no 21 MB download on every restart. torchvision verifies the
# hash prefix in the file name on download; the full SHA-256 is pinned here as well,
# so the build fails if the file ever differs.
ENV TORCH_HOME=/opt/torch
RUN python -c "import torchvision; torchvision.models.efficientnet_b0(weights=torchvision.models.EfficientNet_B0_Weights.IMAGENET1K_V1)" \
 && echo "7f5810bc96def8f7552d5b7e68d53c4786f81167d28291b21c0d90e1fca14934  /opt/torch/hub/checkpoints/efficientnet_b0_rwightman-7f5810bc.pth" | sha256sum -c -
COPY . .
# Port 5002 is fixed in config.py. Set VISUAL_ML_HOST=:: in Railway so the private network can reach it.
EXPOSE 5002
# serve.py runs the Flask app under waitress (production WSGI server); `python app.py` is for local dev.
CMD ["python", "serve.py"]
