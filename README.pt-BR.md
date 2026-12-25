# whoknows

O seu app conversa com um rastreador de erros, um meio de pagamento e uma API de IA, e é difícil dizer com certeza quais dados pessoais cada um recebe. O whoknows roda o seu app Node.js e mostra isso, sem mudar nada no seu código.

[![CI](https://github.com/marden-melo/whoknows/actions/workflows/ci.yml/badge.svg)](https://github.com/marden-melo/whoknows/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/whoknows)](https://www.npmjs.com/package/whoknows)

[English](https://github.com/marden-melo/whoknows/blob/main/README.md)

```sh
npx whoknows -- npm run dev
```

Use o app normalmente, com dados de teste. Quando você parar, sai o relatório. Este é de uma loja em Express, depois de um pedido:

```
$ npx whoknows -- node server.mjs

whoknows

api.openai.com       cpf, email in body messages[].content
                     not inspected: image/png content in base64
api.resend.com       email in body to, body from
api.stripe.com       email in body email
o1.ingest.sentry.io  cpf in body user.cpf, body request.data.customer.cpf
                     email in body user.email, body request.data.customer.email and 1 more
                     not inspected: image/png content in base64
stock.example.com    nothing found

4 of 5 hosts got data that whoknows recognizes. 2 could not be fully inspected.
```

A saída é real, com os SDKs reais, dados inventados e um servidor local no lugar dos serviços. O e-mail na Stripe é esperado. O CPF e o pedido inteiro no rastreador de erros podem ser uma surpresa: a loja só disse ao Sentry quem era o usuário, e o SDK acrescentou a requisição.

Decidir se cada linha está certa é com você. O whoknows mostra fatos. Ele não diz se o seu app cumpre a LGPD, o GDPR ou qualquer outra lei.

## O que ele encontra

| Nome    | O que é                                                                                                                          |
| ------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `email` | Endereços de e-mail                                                                                                              |
| `card`  | Cartões de pagamento, pela bandeira e pelo dígito verificador                                                                    |
| `cpf`   | CPF, pelos dígitos verificadores                                                                                                 |
| `cnpj`  | CNPJ, pelos dígitos verificadores, inclusive o novo, com letras                                                                  |
| `phone` | Telefones que começam com `+` e o código do país, ou que estão em um campo com nome como `phone`, `tel`, `telefone` ou `celular` |
| `iban`  | Contas bancárias dos países que usam IBAN, pelo tamanho e pelos dígitos verificadores                                            |

Ele procura no endereço, nos cabeçalhos e no corpo, e dentro de JSON, formulários, uploads, conteúdo comprimido, percent-encoding e base64.

Um CPF ou CNPJ sem a pontuação de sempre só conta se o nome do campo ou o texto logo antes disser o que ele é, ou se o CNPJ for da filial `0001`, a mais comum. Um em cada cem números desse tamanho passa nos dígitos verificadores por acaso. Pelo mesmo motivo, um número de cartão sem espaços em um campo como `order_id` fica de fora. Em outros lugares, cerca de dois em cada cem números aleatórios de 16 dígitos ainda parecem um cartão.

Nomes de pessoas, endereços de rua e datas de nascimento parecem um texto qualquer, então ele não os encontra sozinho. Informe o valor que você vai usar no teste:

```sh
npx whoknows --track "Maria Silva" --track address="Rua das Flores, 12" -- npm run dev
```

Ele passa a procurar esses valores exatos, com letras maiúsculas ou minúsculas, e também em base64, em hexadecimal e como hash MD5, SHA-1 ou SHA-256, que é como as plataformas de anúncios costumam receber e-mails. Sem `--track`, um e-mail em hash não é reconhecido.

## `not inspected` não é `nothing found`

`nothing found` (nada encontrado) quer dizer que tudo que foi enviado para aquele endereço foi lido, e nenhum dos tipos acima estava ali.

`not inspected` (não inspecionado) quer dizer que algo não pôde ser lido: uma imagem, um protocol buffer, um corpo com mais de 5 MB, uma conexão com banco de dados, UDP, uma requisição cortada porque o processo foi encerrado à força ou um processo que continua depois que o seu comando terminou. Quando uma parte do conteúdo pôde ser lida, a linha mostra o que havia nela.

## No CI

Veja o relatório e aceite o que está certo. Depois, faça os testes falharem quando um endereço receber algo novo:

```sh
npx whoknows --save whoknows.json -- npm test
npx whoknows --baseline whoknows.json -- npm test
```

Uma requisição respondida por um mock, como o nock ou o MSW, nunca sai do seu app e por isso não aparece no relatório.

O arquivo tem endereços e tipos, e você pode editá-lo. Um nome como `*.ingest.sentry.io` vale para todos os endereços que terminam assim:

```json
{
  "format": 1,
  "accepted": {
    "*.ingest.sentry.io": ["email"],
    "api.stripe.com": ["card", "email"],
    "files.example.com": ["not-inspected"]
  }
}
```

| Opção                  |                                                                                                      |
| ---------------------- | ---------------------------------------------------------------------------------------------------- |
| `--track <valor>`      | Procura também este valor. Dê um nome a ele com `nome=valor`. Pode ser repetida                      |
| `--live`               | Mostra cada coisa na hora em que é enviada, e não só no fim                                          |
| `--baseline <arquivo>` | Falha se for enviado algo que não está aceito neste arquivo                                          |
| `--save <arquivo>`     | Aceita o que foi enviado nesta execução, somando ao arquivo                                          |
| `--local`              | Inclui o que é enviado para este mesmo computador, como um banco de dados local                      |
| `--json`               | Mostra o relatório em JSON, com todos os lugares. O que o seu comando imprime passa a sair no stderr |

O código de saída do seu comando é mantido. Se ele for 0, o whoknows termina com 1 quando algo não está no arquivo e com 2 quando não conseguiu fazer o que você pediu.

## O que ele faz com os dados

Os valores nunca são mostrados, salvos ou enviados. O relatório tem endereços, tipos e nomes de campos. Um nome que parece um dado, como um e-mail usado como chave, vira `*`, e um endereço como `52998224725.example.com` vira `***.example.com`. O nome de uma pessoa usado como chave ou como endereço apareceria.

O whoknows não faz nenhuma conexão de rede. Enquanto o seu comando roda, anotações com o mesmo conteúdo do relatório ficam em uma pasta temporária que só o seu usuário pode abrir, junto com os valores que você passou em `--track`. A pasta é apagada no fim, mas continua lá se o próprio whoknows for morto com `kill -9`.

## O que ele faz com o seu app

Ele é carregado em cada processo Node.js pela variável `NODE_OPTIONS` e copia o que passa pelos sockets antes de ser criptografado. Por isso funciona igual com `fetch`, `undici`, `http`, `https`, axios, HTTP/2, WebSocket e SMTP. Não há proxy nem certificado para instalar. Requisições, respostas e erros continuam iguais, e os testes comparam byte a byte com e sem ele. Só o rastro (stack trace) de um erro pode ter uma linha a mais.

É uma ferramenta para desenvolvimento e testes, não para produção. A leitura acontece na mesma thread do seu app. Em um Apple M4 com Node.js 24, isto foi o que ele acrescentou:

- 0,1 s ao comando inteiro, uma vez
- 25 ms e 15 MB de memória a cada processo do Node.js
- menos de 0,1 ms a uma requisição de 1 KB, e 1,5 ms a uma de 100 KB de JSON
- cerca de 0,1 s a um corpo de 5 MB, ou 0,25 s com `--track`

Ele guarda no máximo 50 MB de conteúdo ainda não lido.

## O que ele não vê

- **O que você não usou.** Só conta o código que rodou durante o seu teste.
- **O navegador.** Os scripts de análise das suas páginas enviam dados por conta própria.
- **Programas que não são Node.js**, como o `curl` ou um script em Python, e módulos nativos que abrem as próprias conexões.
- **HTTP/3.**
- **O que os serviços fazem depois**, ou os dados que voltam nas respostas.
- **Bancos de dados.** A conexão aparece como `not inspected`, ou fica de fora se o banco estiver neste mesmo computador. Ele não lê as consultas.
- **Um processo ou worker thread que o seu app inicia com `env` próprio**, sem `NODE_OPTIONS`, ou um script do npm que substitui essa variável. O relatório tem uma linha `not inspected` para eles.
- **Texto que o seu app criptografa ou transforma em hash**, a não ser que seja o hash de um valor informado em `--track`.

Quando você roda pelo `npm`, as conexões do próprio npm também aparecem. Se uma biblioteca descobre o endereço IP sozinha e se conecta sem TLS, o relatório pode mostrar o IP no lugar do nome.

## Outras ferramentas

- [HoundDog.ai](https://github.com/hounddogai/hounddog), [Bearer CLI](https://github.com/Bearer/bearer) e [Privado](https://github.com/Privado-Inc/privado) leem o seu código-fonte. Elas cobrem caminhos que você nunca executa, e mais linguagens e tipos de dados. O whoknows mostra o que saiu do app em uma execução, inclusive o que um SDK acrescenta sozinho. Uma abordagem completa a outra.
- [pii-mitm-leak-proxy](https://github.com/jakublech/pii-mitm-leak-proxy) e outras ferramentas baseadas no [mitmproxy](https://github.com/mitmproxy/mitmproxy) também olham o tráfego real, de qualquer linguagem. O app precisa passar pelo proxy e confiar no certificado dele.
- Bibliotecas como [@redactpii/node](https://www.npmjs.com/package/@redactpii/node) removem dados pessoais de um texto. Você as chama no seu código, e o whoknows pode mostrar onde.

## Como contribuir

É preciso ter o Node.js 22.18 ou mais novo. O [CONTRIBUTING.md](https://github.com/marden-melo/whoknows/blob/main/CONTRIBUTING.md) mostra onde fica cada coisa. Se o whoknows disser `nothing found` para um endereço que recebeu dados pessoais, abra uma issue: esse é o erro mais importante aqui. Pode ser em português.

## Apoio

O whoknows é gratuito e vai continuar assim. Se ele ajudou você, dá para [apoiar pelo Mercado Pago](https://link.mercadopago.com.br/hangup) ou pelo [GitHub Sponsors](https://github.com/sponsors/marden-melo).

## Licença

[MIT](https://github.com/marden-melo/whoknows/blob/main/LICENSE)
