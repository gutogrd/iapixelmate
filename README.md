# Imagemeditor

Editor web de imagens por instrução de texto. Carregue um arquivo PNG, JPEG ou WebP de até 10 MB, descreva a alteração e escolha o formato da saída. Compare o original com a edição, baixe o PNG ou use o resultado como base para a próxima edição.

## Executar

Requer Node.js 22 ou superior. O projeto não tem dependências npm.

1. Copie `.env.example` para `.env` e preencha `OPENAI_API_KEY`. A chave fica no servidor.
2. Execute `npm start`.
3. Abra http://127.0.0.1:3000 no mesmo computador.

O servidor envia a imagem e a instrução para a API de edição de imagens da OpenAI. O modelo padrão é `gpt-image-1.5` e pode ser alterado com `OPENAI_IMAGE_MODEL`. A API pode gerar custos na conta associada à chave. Os arquivos ficam apenas na memória durante a requisição e as prévias permanecem no navegador até recarregar a página.

## Hospedar em um servidor

Execute `npm start` com um gerenciador de processos. Para uso remoto, configure HTTPS em um proxy reverso e mantenha o Node atrás dele. Use `EDITOR_PASSWORD` com uma senha forte para habilitar a autenticação HTTP Basic. O usuário é `editor`. Defina `HOST=0.0.0.0` somente se o proxy ou a plataforma precisar acessar o Node pela rede. O servidor exige senha nesse caso quando a chave de IA está configurada. Configure o proxy para receber requisições de pelo menos 11 MB e aguardar até 5 minutos pela resposta.

Rode `npm run check` para verificar a sintaxe dos scripts.
