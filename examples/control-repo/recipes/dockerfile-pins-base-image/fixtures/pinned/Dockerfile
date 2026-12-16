ARG RUNTIME=gcr.io/distroless/nodejs22-debian12:nonroot
FROM --platform=$BUILDPLATFORM node:22.11-slim AS build
WORKDIR /app
COPY . .
RUN npm ci && npm run build

FROM ${RUNTIME}
COPY --from=build /app/dist /app
CMD ["/app/server.js"]
