FROM python:3.15-slim@sha256:0f67aa500f18586fe4e9bb124c4431661e28e5254fddab76027fc8b8fc751b8a

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY soul.md cartridge.yaml agent.py ./
COPY memory/ ./memory/

# The factory refuses an image that runs as root, and mounts everything but /tmp read-only.
USER 1000:1000

ENTRYPOINT ["python3", "agent.py"]
