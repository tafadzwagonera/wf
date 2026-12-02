import { UI_SERVE_DEFAULT_PORT } from '../common/constant';
import { resolveUrlPort, type WfReviewUiConfig } from '../common/types/config.schema';

export interface ResolvedUiServe {
  command: string;
  port: number;
  url: string;
}

export const resolveUiServe = (serve: WfReviewUiConfig['serve']): ResolvedUiServe => {
  const port = serve.port ?? (serve.url ? resolveUrlPort(serve.url) : UI_SERVE_DEFAULT_PORT);
  return {
    command: serve.command.replaceAll('{port}', String(port)),
    port,
    url: serve.url ?? `http://127.0.0.1:${port}`,
  };
};
