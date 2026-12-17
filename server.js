import { loadConfig } from './config.js';
import { createStorage } from './storage.js';
import { createApp } from './app.js';

const config = loadConfig();
const storage = createStorage();
const { server } = createApp({ config, storage });

// Limpeza periódica: projetos e envios por link que ninguém confirmou (e os arquivos soltos no armazenamento).
if (storage.cleanupOrphans) {
  const olderThanMs = config.cleanupOlderThanHours * 3600_000;
  const run = async () => {
    try {
      const done = await storage.cleanupOrphans({ olderThanMs });
      console.log(JSON.stringify({ t: new Date().toISOString(), event: 'limpeza', ...done }));
    } catch (error) {
      console.error('Pixelmate: limpeza falhou:', error.message);
    }
  };
  setTimeout(run, 60_000).unref();
  setInterval(run, config.cleanupEveryHours * 3600_000).unref();
}

server.listen(config.port, config.host, () => console.log(
  'IA Pixelmate ouvindo em ' + config.host + ':' + server.address().port
  + ' (armazenamento: ' + storage.kind + ', login: ' + config.authMode + ')'));
