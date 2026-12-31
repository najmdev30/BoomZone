# Boom Arena authoritative server — container image.
# Works on Faable Deploy (link the repo), Fly.io, Railway, Render,
# or any Docker host. Set DATABASE_URL in the host's environment;
# the platform-provided PORT is honoured automatically.
FROM node:20-alpine

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund || npm install --omit=dev --no-audit --no-fund
COPY . .
RUN mkdir -p data

ENV NODE_ENV=production
EXPOSE 8080
CMD ["node", "server.js"]
