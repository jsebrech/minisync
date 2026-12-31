ARG DEBIAN_CODENAME=bookworm
FROM node:22-${DEBIAN_CODENAME}
ARG DEBIAN_CODENAME

RUN apt-get update && apt-get install -y --no-install-recommends \
        git chromium ca-certificates curl \
    && install -m 0755 -d /etc/apt/keyrings \
    && curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc \
    && chmod a+r /etc/apt/keyrings/docker.asc \
    && echo "deb [signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian ${DEBIAN_CODENAME} stable" \
        > /etc/apt/sources.list.d/docker.list \
    && apt-get update && apt-get install -y --no-install-recommends docker-ce-cli \
    && rm -rf /var/lib/apt/lists/*

# a wrapper, as Chromium refuses to run as root without --no-sandbox
RUN printf '#!/bin/sh\nexec /usr/bin/chromium --no-sandbox "$@"\n' > /usr/local/bin/chromium-no-sandbox \
    && chmod +x /usr/local/bin/chromium-no-sandbox

RUN curl -LsSf https://astral.sh/uv/install.sh | sh \
    && export PATH="$HOME/.local/bin:$PATH" \
    && uv tool install --python 3.14 mistral-vibe \
    && ln -sf "$HOME/.local/bin/uv" "$HOME/.local/bin/vibe" /usr/local/bin/

# the CLI only; `agent-browser install` (its Chrome for Testing download) is
# deliberately not run: AGENT_BROWSER_EXECUTABLE_PATH points at the one Chromium
RUN npm install -g agent-browser
