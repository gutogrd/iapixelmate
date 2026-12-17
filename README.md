# IA Pixelmate

App para revisar imagens geradas no ChatGPT, que roda no seu computador (modo local) ou como ferramenta interna da equipe GC no servidor (https://pixelmate.estrategiagc.com.br). O ChatGPT identifica os elementos e fornece as coordenadas. O app mostra essas regiões como áreas clicáveis e guarda suas instruções no arquivo de revisão que você baixa.

## Executar na VPS da GC (equipe)

No servidor o app roda em Docker (`/opt/iapixelmate`, container `pixelmate`, sem porta no host, atrás do Traefik):

- **Login**: o login único da GC. O app lê o cookie `gc-auth` (domínio `.estrategiagc.com.br`) da Central, valida o usuário no Supabase do GC CORE e libera só a equipe (`profiles.role` em `super_admin, agency_admin, admin, colaborador`; ajustável em `PIXELMATE_STAFF_ROLES`). Sem sessão, vai para https://app.estrategiagc.com.br/login; quem não é da equipe vê a página "Sem acesso". Depois de entrar na Central, abra de novo o endereço do Pixelmate.
- **Dados**: Supabase da VPS (tabelas `pixelmate_*` com RLS ligado e sem policies, só o servidor acessa com a service role; bucket privado `pixelmate`). SQL em `migrations/`. Cada projeto, chave e resultado guarda quem criou.
- **Arquivos pesados não passam pelo container**: download e upload usam links assinados do Storage (https://db.estrategiagc.com.br), de curta duração. O servidor só gera o link e registra os metadados. O editor tem, em cada versão do histórico, os botões **Baixar original** e **Baixar revisada** (tamanho cheio, funciona no celular).
- **Chaves PM-…**: valem 7 dias para quem usa só a chave (plugin/ChatGPT). A equipe logada continua abrindo o histórico antigo. Há limite de tentativas inválidas por IP (padrão 20 por 15 min).
- **Token do plugin**: criar um projeto ou listar pendências a partir do plugin exige o token pessoal. No app, clique em **Token do plugin**, gere e guarde o valor (aparece uma vez; só o hash fica no banco, vale 30 dias e pode ser revogado). No ambiente do plugin: `PIXELMATE_URL=https://pixelmate.estrategiagc.com.br` e `PIXELMATE_TOKEN=PMT-…`.
- **Revalidação da equipe**: o token do plugin (PMT-…) e as conexões de IA consultam o GC CORE a cada uso (cache de 5 min). Quem saiu da equipe, ou foi bloqueado, deixa de valer na hora (precisa de `CORE_SUPABASE_SERVICE_KEY`).
- **Envio direto**: o editor sobe a imagem ao Storage por link assinado e o servidor copia a imagem do projeto ao gerar uma chave de revisão; nada de imagem passa pelo container (o limite global do Storage é 5 GB, o app aceita até `PIXELMATE_MAX_FILE_BYTES`, padrão 200 MB). No celular há a página `/enviar/<projeto>` para escolher a foto.
- **Limpeza**: a cada 6 h o app apaga projetos e anexos criados por link e nunca confirmados há mais de 24 h, com os arquivos do bucket.

## IA como diretor (motor de camadas + MCP)

O Pixelmate não chama nenhuma API de IA. A IA (Claude ou ChatGPT, também no celular, pela assinatura da pessoa) conecta-se por um conector MCP, lê o projeto e manda **comandos JSON pequenos**; o Pixelmate aplica, renderiza e guarda cada resultado como uma nova versão do projeto. Exige o armazenamento Supabase (no modo local/disco o motor e o MCP não existem).

- **Conector**: `https://pixelmate.estrategiagc.com.br/mcp` (OAuth 2.1 com registro dinâmico e PKCE). Em claude.ai ou ChatGPT adicione um conector personalizado com esse endereço; a pessoa autoriza com o login da GC (só equipe). Tokens ficam como hash, o acesso vale 1 h, o refresh 60 dias com rotação (reuso derruba a autorização), e tudo pode ser desligado em **Conexões de IA** no app.
- **Ferramentas**: `listar_projetos`, `ver_projeto` (estado, versões, composição, miniatura WebP leve e links), `criar_projeto`, `importar_imagem_url` (SSRF: https/443, IPs internos e DNS validados, 3 redirecionamentos, 25 MB, tipo pelos bytes), `anexar_imagem`, `formato_composicao`, `aplicar_edicao`, `desfazer`, `restaurar_versao`, `pendencias`, `ler_revisao`, `devolver_resultado`, `obter_links`. As ferramentas trocam links assinados e miniaturas, nunca arquivos grandes em base64. Cada uso é registrado (quem, qual IA, ferramenta, projeto).
- **Motor** (`engine/`): sharp/libvips + fonte Inter (medida e desenhada como caminhos SVG, sem depender de fontes do sistema). Canvas 1:1, 4:5, 9:16, 16:9 ou livre; base em cor ou imagem (recorte, cobrir/conter); camadas de texto (caixa, alinhamento, quebra de linha, fundo), formas (retângulo, círculo, linha, seta) e imagem (logo/foto com posição, escala, opacidade); ajustes globais de brilho, contraste e saturação. Documento validado de forma estrita. Limites: 50 camadas, lado até 8000 px, até 16 megapixels, 100 comandos por chamada, 30 s por renderização, uma renderização por vez (fila de 3).
- **Memória**: o container tem 512 MB (era 256). Uma renderização de 16 MP com origem de 16 MP pico em cerca de 365 MiB (`node scripts/medir-memoria.mjs`); o Node roda com `--expose-gc` para devolver os buffers entre etapas.

Variáveis (`.env.example`): `PIXELMATE_STORAGE`, `PIXELMATE_SUPABASE_URL` (interna), `PIXELMATE_SUPABASE_PUBLIC_URL` (a que vai nos links), `PIXELMATE_SUPABASE_SERVICE_KEY`, `CORE_SUPABASE_URL`, `CORE_SUPABASE_ANON_KEY`, `CORE_SUPABASE_SERVICE_KEY` (revalidar quem é da equipe), `PIXELMATE_PUBLIC_URL=https://pixelmate.estrategiagc.com.br` (metadados do OAuth), `TRUST_PROXY=1` atrás do Traefik. Testes: `npm test` (o teste contra o Supabase real precisa de `PIXELMATE_TEST_SUPABASE_URL/KEY`). O login de teste (`PIXELMATE_AUTH=test`) só existe fora de produção e o servidor se recusa a subir com ele em produção.

## Executar no seu computador (modo local)

Com Node.js 22 ou superior, rode `npm start` (sem variáveis de Supabase, usa a pasta local e não pede login) na pasta do projeto e abra http://127.0.0.1:3000. Não é preciso instalar dependências nem configurar uma chave de API. A imagem e o JSON são lidos pelo navegador durante a edição. Gere uma chave ou baixe o JSON para guardar o conteúdo selecionado antes de fechar a página.

O editor abre em modo escuro com a imagem de teste Café da Serra. Clique em uma região numerada, escreva uma instrução e baixe a revisão para experimentar o fluxo.

A interface usa a marca, a tipografia e o teal do [design system do GC Hub](https://github.com/gutogrd/design-sys/tree/main/gc-hub), sobre superfícies pretas.

## Plugin IA Pixelmate

O projeto inclui um [plugin local para ChatGPT Desktop e Codex](plugins/ia-pixelmate/README.md). Ele pode ser escolhido automaticamente em pedidos de edição compatíveis ou invocado explicitamente por menção.

## Revisar uma imagem

### Abrir pelo ChatGPT

Com o app rodando no mesmo computador ou ambiente Cloud em que o ChatGPT tem acesso aos arquivos, peça para abrir o IA Pixelmate. `npm run abrir` devolve o endereço local do editor. Use esse endereço no próprio computador ou a prévia privada no Cloud. Os projetos salvos aparecem no **Histórico de alterações**.

Para pedir “gere uma imagem e envie ao IA Pixelmate”, o ChatGPT deve salvar a imagem e, se houver elementos clicáveis, o arquivo de marcações. No diretório do app, execute:

```bash
npm run abrir -- caminho/da/imagem.png caminho/das/marcacoes.json
```

O comando grava o projeto no disco e devolve um endereço `/?projeto=…` que já abre a imagem com as marcações. O JSON é opcional. Na nuvem, use o mesmo caminho na URL da prévia privada. O rascunho é salvo enquanto você edita e pode ser reaberto pelo endereço do projeto ou pelo botão **Abrir projeto**.

### Editar e receber o resultado

1. Gere a imagem no ChatGPT e salve o arquivo. Na mesma conversa, peça o JSON de marcações usando o exemplo abaixo. Se necessário, anexe o arquivo que você salvou.
2. No app, abra a imagem e, se tiver, o JSON de marcações. Selecione uma região ou crie uma anotação com **Marcar**, **Lápis**, **Texto**, **Círculo**, **Quadrado** ou **Seta**. Em **Texto**, escreva antes de posicionar o texto na imagem. Para reposicionar, selecione **Mover** e arraste a marcação ou use as setas do teclado. **Excluir elemento** remove a seleção. **Desfazer** recupera a última criação, movimentação ou exclusão.
3. Escreva a observação e ligue a chave do elemento para incluí-lo na revisão. Desligue a chave para editar a observação novamente. **Revisar tudo** liga ou desliga todas as chaves. Use **Edição geral** para instruções sobre a imagem inteira, mesmo com todas as chaves desligadas.
4. Clique em **Gerar chave** e em **Copiar pedido para o chat**. Cole o pedido no ChatGPT no mesmo ambiente em que o servidor está disponível. O pedido inclui a instrução de devolver a imagem revisada ao Pixelmate. Cada chave registra a imagem original, a edição geral e os elementos ligados naquele momento. Alterações posteriores exigem uma nova chave.
5. Se preferir trabalhar com arquivos, use **Baixar JSON** no rodapé e anexe o JSON com a imagem original no chat. O arquivo contém a edição geral e os elementos ligados.
6. Em **Histórico de alterações**, confira os projetos e suas versões. Quando o ChatGPT devolver o resultado, clique em **Abrir revisada** para iniciar outra rodada no mesmo projeto. **Restaurar original** reabre a imagem e as anotações daquela revisão. O histórico e a indicação da versão ativa vêm da pasta de dados do app e acompanham os arquivos ao trocar de navegador.
7. Use **Baixar imagem** no editor para usar a imagem revisada fora do Pixelmate. Os arquivos do projeto continuam na pasta de dados.

### Ler uma revisão pela chave

Use `GET /api/revisoes` para ler as anotações ou `GET /api/revisoes/imagem` para obter a imagem original. Envie a chave no cabeçalho `Authorization: Bearer <chave>`.

Depois de editar, envie os bytes da imagem em `POST /api/revisoes/resultado`, com a mesma chave e `Content-Type` de PNG, JPEG ou WebP. A imagem devolvida fica em `GET /api/revisoes/resultado` e a original continua disponível. Cada chave guarda um resultado. Reenviar o mesmo arquivo é permitido. Para guardar outra edição, gere uma nova chave. Quem tem a chave e acesso ao servidor pode ler a revisão e enviar seu resultado. Na internet a chave vale 7 dias.

Com o Supabase, também há rotas de **link assinado** para arquivos grandes, sem passar bytes pelo servidor: `GET /api/revisoes/links` (links de download), `POST /api/revisoes/resultado/link` (corpo `{"contentType":"image/png"}`; devolve `{method:"PUT", url}` para enviar o arquivo) e `POST /api/revisoes/resultado/confirmar`; para projetos novos, `POST /api/projetos/upload-link` e `POST /api/projetos/<id>/imagem/confirmar` (exigem login ou token).

## Pasta de dados

Por padrão, o app cria `ia-pixelmate-dados/` ao lado da pasta do código. Para escolher outro local, copie `.env.example` para `.env` e configure `PIXELMATE_DATA_DIR` com um caminho persistente no computador ou no ambiente de edição. O servidor escuta em `127.0.0.1` por padrão. Na nuvem, abra o app pela prévia privada do ambiente.

```text
ia-pixelmate-dados/
  projetos/
    cafe-da-serra-<id>/
      projeto.json
      rascunho.json
      entrada.png
      ativa.json
      versoes/
        PM-<chave>/
          versao.json
          revisao.json
          original.jpg
          resultado/
            imagem.png
```

Cada versão preserva exatamente a imagem usada como entrada. Uma nova rodada aberta a partir do histórico continua no mesmo projeto. Restaurar uma versão atualiza `ativa.json` sem sobrescrever imagens ou revisões anteriores. Para levar o histórico para outro computador ou ambiente, copie a pasta de dados inteira.

As revisões antigas de `.revisoes/` são copiadas para o novo formato, preservando as chaves e os arquivos originais. Se já usa `REVIEW_DIR`, o app também aceita esse caminho como origem da migração e como diretório de dados quando `PIXELMATE_DATA_DIR` está vazio.

### Pedido de marcação para o ChatGPT

> Analise a imagem que acabamos de gerar e crie um arquivo JSON de marcações para o IA Pixelmate. Identifique os elementos que podem ser revisados. Para cada elemento, use um ID único, um nome curto e um retângulo com coordenadas percentuais relativas à imagem inteira. Siga este formato e calcule as coordenadas olhando para a imagem real.

```json
{
  "version": 1,
  "image": "minha-imagem.png",
  "elements": [
    {
      "id": "titulo",
      "label": "Título principal",
      "description": "Texto no topo do anúncio",
      "x": 12,
      "y": 8,
      "width": 76,
      "height": 18
    }
  ]
}
```

O canto superior esquerdo é `(0, 0)`. Os valores vão de 0 a 100. `width` e `height` são as dimensões do retângulo, em percentuais da imagem. `image` e `description` são opcionais. Se você incluir `image`, use o nome do arquivo que será aberto no app.

### Pedido de revisão para o ChatGPT

> Use a imagem original e a revisão. Aplique a instrução `generalInstruction` à imagem inteira. Para os elementos ligados, use `instruction` e `annotation`, quando presentes, junto do nome e das coordenadas para orientar a edição. As formas desenhadas são referências de revisão. Gere e devolva a imagem revisada.

Em uma nova rodada, peça as marcações com base na nova imagem, pois os elementos podem ter mudado de posição.
