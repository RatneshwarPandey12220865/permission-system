# One image recipe for every Node service; pick the service with --build-arg SERVICE=pdp|gateway|worker|demo-api
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY services/pdp/package.json services/pdp/
COPY services/gateway/package.json services/gateway/
COPY services/worker/package.json services/worker/
COPY services/demo-api/package.json services/demo-api/
COPY apps/dashboard/package.json apps/dashboard/
RUN npm ci --no-audit --no-fund --include-workspace-root \
      -w @perm/shared -w @perm/pdp -w @perm/gateway -w @perm/worker -w @perm/demo-api
COPY packages packages
COPY services services
RUN npm run build

FROM node:22-alpine
ARG SERVICE
ENV NODE_ENV=production SERVICE=${SERVICE}
WORKDIR /app
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/package.json ./
COPY --from=build /app/packages packages
COPY --from=build /app/services services
COPY db db
COPY scripts scripts
COPY policies policies
USER node
CMD ["sh", "-c", "exec node services/${SERVICE}/dist/index.js"]
