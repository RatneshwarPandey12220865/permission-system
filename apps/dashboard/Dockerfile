FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY services/pdp/package.json services/pdp/
COPY services/gateway/package.json services/gateway/
COPY services/worker/package.json services/worker/
COPY services/demo-api/package.json services/demo-api/
COPY apps/dashboard/package.json apps/dashboard/
RUN npm ci --no-audit --no-fund -w @perm/dashboard
COPY apps/dashboard apps/dashboard
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build -w @perm/dashboard

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOSTNAME=0.0.0.0 PORT=3000
COPY --from=build /app/apps/dashboard/.next/standalone ./
COPY --from=build /app/apps/dashboard/.next/static ./apps/dashboard/.next/static
USER node
EXPOSE 3000
CMD ["node", "apps/dashboard/server.js"]
