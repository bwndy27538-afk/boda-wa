FROM node:20-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
ENV PORT=7860
ENV DATA_DIR=/data
EXPOSE 7860
CMD ["npm", "start"]
