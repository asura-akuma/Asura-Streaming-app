FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production NO_HTTPS=1 DATA_DIR=/data
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --foreground-scripts
COPY server.js ./
COPY lib ./lib
COPY public ./public
RUN mkdir -p /data
EXPOSE 4000
CMD ["node", "server.js"]
