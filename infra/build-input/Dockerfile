FROM python:3.13-slim
RUN pip install --no-cache-dir azure-identity==1.25.1 azure-storage-blob==12.27.1
COPY prepare.py app.Dockerfile nginx.conf /opt/appmgr/
