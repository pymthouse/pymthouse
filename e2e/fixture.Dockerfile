FROM python:3.13-alpine
RUN apk add --no-cache openssl && pip install --no-cache-dir kafka-python==2.2.15 pg8000==1.31.2
WORKDIR /fixture
COPY fixtures/ .
