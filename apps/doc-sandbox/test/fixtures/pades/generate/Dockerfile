# DEV-TIME TOOL ONLY (TC-22 Q6): generates the synthetic PAdES fixtures F1-F13. Never referenced by compose, CI default jobs or the
# doc-sandbox image. The network is needed only by this build (hash-checked pip); run with --network none (see README).
FROM python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016
COPY requirements.txt /tmp/requirements.txt
RUN pip install --no-cache-dir --require-hashes --only-binary=:all: -r /tmp/requirements.txt && rm /tmp/requirements.txt
ENV PYTHONHASHSEED=0 PYTHONDONTWRITEBYTECODE=1 TZ=UTC
USER 10001:10001
WORKDIR /out
ENTRYPOINT ["python", "-I", "/gen/generate.py", "/out"]
