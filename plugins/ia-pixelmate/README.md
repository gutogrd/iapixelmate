# Plugin IA Pixelmate

Plugin local para o **ChatGPT Desktop em Work** e para **Codex**. Ele identifica pedidos de abrir o editor, enviar imagens com marcações e aplicar revisões. A skill pode ser escolhida automaticamente quando o pedido combina com sua descrição. Para selecionar explicitamente, mencione **@IA Pixelmate** no desktop ou **$ia-pixelmate** no Codex.

## Instalar

Mantenha o arquivo `.agents/plugins/marketplace.json` e a pasta `plugins/ia-pixelmate/` na mesma raiz de catálogo que veio no ZIP. Abra essa raiz como projeto confiável no desktop, reinicie o app e instale **IA Pixelmate** na fonte **IA Pixelmate Local** da aba Plugins. Abra um novo chat com acesso ao ambiente local.

Se preferir registrar o catálogo pelo Codex CLI, rode na raiz extraída:

```bash
codex plugin marketplace add .
codex plugin add ia-pixelmate@ia-pixelmate-local
```

O plugin local usa o sistema de arquivos e o servidor que estão no ambiente em que o assistente executa comandos. Quando o editor estiver no seu PC, use um chat com acesso a esse PC. Quando estiver no Cloud, use um chat com acesso à mesma instância. A publicação no catálogo público e o suporte a chats sem acesso ao computador têm outro fluxo.

## Usar com o servidor da equipe GC

Defina no ambiente do assistente `PIXELMATE_URL=https://pixelmate.estrategiagc.com.br` e `PIXELMATE_TOKEN=PMT-…`. O token é pessoal: entre no app com o login da GC, clique em **Token do plugin**, gere e copie (aparece uma vez; vale 30 dias; dá para revogar). A chave `PM-…` de cada revisão vale 7 dias. Imagens e resultados trafegam por links assinados direto do Storage.

## Usar

O servidor do editor precisa estar rodando com Node.js 22 ou superior. No checkout do app, use `npm start`. O plugin acessa `http://127.0.0.1:3000`; para outra porta no mesmo ambiente, configure `PIXELMATE_URL` no ambiente de execução do assistente. Se o checkout estiver fora do workspace atual, `PIXELMATE_APP_DIR` indica à skill onde iniciar o app.

- “Abre o IA Pixelmate.”
- “Gera uma arte de lançamento e manda para o Pixelmate com marcações.”
- “Aplica a revisão pendente deste projeto e devolve a imagem ao editor.”

A geração e a edição usam as ferramentas de imagem disponíveis no chat. A skill transporta os arquivos entre o chat e o editor. As imagens, os rascunhos e as revisões continuam no diretório local de dados do IA Pixelmate.

## Conector MCP (Claude e ChatGPT, inclusive no celular)

Além do plugin local, o IA Pixelmate da equipe GC oferece um conector MCP remoto em `https://pixelmate.estrategiagc.com.br/mcp`. Adicione-o como conector personalizado no claude.ai ou no ChatGPT e entre com o login da GC. Com ele a IA lê os projetos, importa imagens por link, edita por camadas (texto, formas, logo, recorte, formato, cor) e devolve links da imagem em tamanho real. As ferramentas `pendencias`, `ler_revisao` e `devolver_resultado` cobrem o mesmo fluxo de revisão do plugin. Veja o README do projeto para os detalhes e para desconectar em **Conexões de IA**.
