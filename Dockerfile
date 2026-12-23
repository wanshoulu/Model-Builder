FROM node:24-bookworm-slim

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3011

WORKDIR /app

# 先安装生产依赖（ssh2 的 install 脚本在受限环境会失败，跳过即可）
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

COPY server.js ./
COPY routes ./routes
COPY tools ./tools
COPY training ./training
COPY config ./config

RUN mkdir -p /app/data/model-training && chown -R node:node /app
USER node

VOLUME ["/app/data"]
EXPOSE 3011

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "require('http').get({host:'127.0.0.1',port:process.env.PORT||3011,path:'/'},function(r){process.exit(r.statusCode<500?0:1)}).on('error',function(){process.exit(1)})"

CMD ["node", "server.js"]
