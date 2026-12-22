FROM python:3.12-slim
RUN pip install --no-cache-dir fastapi uvicorn python-multipart
WORKDIR /srv
COPY server.py .
CMD ["python", "server.py"]
