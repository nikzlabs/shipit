export const NODE_SHIPIT_YAML = `agent:
  install:
    - npm install
compose: docker-compose.yml
`;

export function nodeCompose(opts: { service: string; port: number }): string {
  return `services:
  ${opts.service}:
    image: node:24-slim
    working_dir: /app
    command: npm run dev
    ports:
      - "${opts.port}:${opts.port}"
    volumes:
      - .:/app
`;
}
