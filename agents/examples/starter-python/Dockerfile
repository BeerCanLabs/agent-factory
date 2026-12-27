FROM python:3.12-slim

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY soul.md cartridge.yaml agent.py ./
COPY memory/ ./memory/

# The factory refuses an image that runs as root, and mounts everything but /tmp read-only.
USER 1000:1000

ENTRYPOINT ["python3", "agent.py"]
