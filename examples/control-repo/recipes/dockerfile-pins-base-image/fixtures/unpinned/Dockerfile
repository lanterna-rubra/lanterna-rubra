FROM node AS build
RUN npm ci

FROM build AS test
RUN npm test

FROM nginx:latest
COPY --from=build /app/dist /usr/share/nginx/html
