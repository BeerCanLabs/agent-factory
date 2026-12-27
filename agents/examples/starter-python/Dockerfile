FROM python:3.12-slim@sha256:df5f432ededef71dda688441d1e57f631b2427541ac6cce5cf65da41745d3f76

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY soul.md cartridge.yaml agent.py ./
COPY memory/ ./memory/

# The factory refuses an image that runs as root, and mounts everything but /tmp read-only.
USER 1000:1000

ENTRYPOINT ["python3", "agent.py"]
