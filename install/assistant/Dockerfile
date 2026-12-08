# The assistant's container, for the Otto hub: otto-bots (the assistant, its channels, the schedules) and otto-device
# (its link to the relay), with Claude Code. The container keeps the assistant off the host's files; it isn't a
# security boundary: through the relay it still drives the phone and the user's machines, which is its job.
# From a checkout of this repo:
#   docker build --build-arg OTTO_VERSION=$(git rev-parse --short HEAD) -t otto-assistant -f install/assistant/Dockerfile .
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git procps jq less \
 && rm -rf /var/lib/apt/lists/*
COPY . /opt/otto
RUN cd /opt/otto && npm ci && npm run build && npm prune --omit=dev && sh install/link.sh /usr/local/bin
ARG OTTO_VERSION=unknown
ENV OTTO_VERSION=$OTTO_VERSION
USER node
ENV HOME=/home/node PATH=/home/node/.local/bin:/usr/local/bin:/usr/bin:/bin
WORKDIR /home/node
ENTRYPOINT ["/bin/bash", "/opt/otto/install/assistant/start.sh"]
