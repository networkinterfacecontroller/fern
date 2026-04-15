FROM node:22.12-alpine3.20

RUN npm install -g @stoplight/spectral-cli@6.15.1 --ignore-scripts
RUN echo 'extends: ["spectral:oas"]' > /.spectral.yml

COPY dist /dist
ENTRYPOINT ["node", "--enable-source-maps", "/dist/cli.cjs", "openapi"]
