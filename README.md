# IA Pixelmate

App local para revisar imagens geradas no ChatGPT. O ChatGPT identifica os elementos e fornece as coordenadas. O app mostra essas regiões como áreas clicáveis e guarda suas instruções no arquivo de revisão que você baixa.

## Executar

Com Node.js 22 ou superior, rode `npm start` na pasta do projeto e abra http://127.0.0.1:3000. Não é preciso instalar dependências nem configurar uma chave de API. A imagem e o JSON são lidos pelo navegador durante a edição. Bloqueie a revisão ou baixe o JSON para guardar as anotações antes de fechar a página.

O editor abre em modo escuro com a imagem de teste Café da Serra. Clique em uma região numerada, escreva uma instrução e baixe a revisão para experimentar o fluxo.

A interface usa a marca, a tipografia, o espaçamento e os raios do [design system do GC Hub](https://github.com/gutogrd/design-sys/tree/main/gc-hub), com superfícies navy e cores de texto adaptadas ao tema escuro.

## Revisar uma imagem

1. Gere a imagem no ChatGPT e salve o arquivo. Na mesma conversa, peça o JSON de marcações usando o exemplo abaixo. Se necessário, anexe o arquivo que você salvou.
2. No app, abra a imagem e o JSON. Clique nas regiões destacadas ou selecione seus nomes na lista de elementos.
3. Escreva a alteração desejada em cada elemento. Deixe em branco os que devem permanecer como estão.
4. Clique em **Bloquear revisão**, copie a chave e envie-a ao ChatGPT no mesmo ambiente em que o servidor está disponível. O servidor guarda uma cópia da imagem e das anotações. **Editar novamente** libera o rascunho para novos ajustes. Ao bloquear outra vez, você recebe uma nova chave, e a chave anterior continua apontando para a versão que foi bloqueada.
5. Se preferir trabalhar com arquivos, use **Baixar JSON** e anexe a imagem original e o JSON no ChatGPT. Você também pode importar esse JSON no app para continuar anotando.

### Ler uma revisão pela chave

Use `GET /api/revisoes` para ler as anotações ou `GET /api/revisoes/imagem` para obter a imagem original. Envie a chave no cabeçalho `Authorization: Bearer <chave>`. Qualquer pessoa que tenha a chave e acesso ao servidor pode ler a revisão correspondente.

As revisões ficam no diretório local `.revisoes/`, fora da pasta pública, ou no caminho indicado por `REVIEW_DIR`. Use um diretório persistente se precisar manter as chaves entre reinícios ou mudanças de ambiente.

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

> Use a imagem original anexada e o JSON de revisão. Aplique as instruções do campo `instruction` apenas aos elementos em que esse campo esteja preenchido. Use os nomes e retângulos do JSON para localizar cada elemento. Preserve o restante da imagem tanto quanto possível. Gere e devolva a imagem revisada.

Em uma nova rodada, peça as marcações com base na nova imagem, pois os elementos podem ter mudado de posição.
