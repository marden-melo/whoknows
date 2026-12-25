# whoknows

Your app talks to an error tracker, a payment provider and an AI API, and it is hard to say for sure which personal data each of them gets. Whoknows runs your Node.js app and shows it, without a change in your code.

[![CI](https://github.com/marden-melo/whoknows/actions/workflows/ci.yml/badge.svg)](https://github.com/marden-melo/whoknows/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/whoknows)](https://www.npmjs.com/package/whoknows)

[Português](https://github.com/marden-melo/whoknows/blob/main/README.pt-BR.md)

```sh
npx whoknows -- npm run dev
```

Use the app as usual, with test data. When you stop it, the report comes out. This one is from an Express shop, after one order:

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

The output is real, with the real SDKs, made-up data and a local server in place of the services. The e-mail to Stripe is expected. The document number and the whole order in the error tracker may be a surprise: the shop only told Sentry who the user was, and the SDK added the request.

Whether each line is fine is up to you. Whoknows reports facts. It does not say if your app complies with the GDPR, the LGPD or any other law.

## What it finds

| Name    | What it is                                                                                                          |
| ------- | ------------------------------------------------------------------------------------------------------------------- |
| `email` | E-mail addresses                                                                                                    |
| `card`  | Payment cards, by brand and check digit                                                                             |
| `cpf`   | Brazilian personal documents, by their check digits                                                                 |
| `cnpj`  | Brazilian company documents, by their check digits, including the new ones with letters                             |
| `phone` | Phone numbers that start with `+` and the country code, or that are in a field with a name such as `phone` or `tel` |
| `iban`  | Bank accounts of the countries that use IBAN, by length and check digits                                            |

It looks in the address, the headers and the body, and inside JSON, forms, uploads, compressed content, percent-encoding and base64.

A CPF or a CNPJ without its usual punctuation only counts if the name of the field or the text before it says what it is, or if the CNPJ is the usual `0001` branch. One in a hundred numbers of that size passes the check digits by chance. For the same reason, a card number without spaces in a field such as `order_id` is left out. In other places, about two in a hundred random numbers with 16 digits still look like a card.

Names, street addresses and dates of birth look like any other text, so it can't find them alone. Give it the value that you will use in the test:

```sh
npx whoknows --track "Maria Silva" --track address="Rua das Flores, 12" -- npm run dev
```

It then looks for these exact values in any case, and also in base64, in hex and as an MD5, SHA-1 or SHA-256 hash, which is how ad platforms often get e-mails. Without `--track`, a hashed e-mail is not recognized.

## `not inspected` is not `nothing found`

`nothing found` means that everything sent to that host was read, and none of the kinds above was in it.

`not inspected` means that something could not be read: an image, a protocol buffer, a body over 5 MB, a database connection, UDP, a request that was cut because the process was killed, or a process that goes on after your command has ended. When part of the content could be read, the line shows what was in that part.

## In CI

Look at the report and accept what is right. Then let your tests fail when a host gets something new:

```sh
npx whoknows --save whoknows.json -- npm test
npx whoknows --baseline whoknows.json -- npm test
```

A request that a mock answers, as with nock or MSW, never leaves your app, so it is not in the report.

The file has hosts and kinds, and you can edit it. A name such as `*.ingest.sentry.io` covers all the hosts that end like that:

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

| Option              |                                                                                          |
| ------------------- | ---------------------------------------------------------------------------------------- |
| `--track <value>`   | Also look for this value. Give it a name with `name=value`. Can be repeated              |
| `--live`            | Show each thing when it is sent, and not only at the end                                 |
| `--baseline <file>` | Fail if something is sent that is not accepted in this file                              |
| `--save <file>`     | Accept what was sent in this run, adding it to the file                                  |
| `--local`           | Include what is sent to this same computer, such as a local database                     |
| `--json`            | Print the report as JSON, with every place. What your command prints then goes to stderr |

The exit code of your command is kept. If it is 0, whoknows exits with 1 when something is not in the baseline and with 2 when it could not do what you asked.

## What it does with the data

The values are never printed, saved or sent. The report has hosts, kinds and the names of the fields. A name that looks like data itself, such as an e-mail used as a key, becomes `*`, and a host such as `52998224725.example.com` becomes `***.example.com`. A person's name used as a key or as a host would show.

Whoknows makes no network connection. While your command runs, notes with the same content as the report stay in a temporary folder that only your user can open, next to the values you gave to `--track`. The folder is deleted at the end, but it stays there if whoknows itself is killed with `kill -9`.

## What it does to your app

It is loaded into each Node.js process with `NODE_OPTIONS` and copies what goes through the sockets before it is encrypted, so it works the same with `fetch`, `undici`, `http`, `https`, axios, HTTP/2, WebSocket and SMTP. There is no proxy and no certificate to install. Requests, answers and errors stay the same, and the tests compare them byte by byte with and without it. Only the trace of an error can have one line more.

It is a tool for development and tests, not for production. It reads in the same thread as your app. On an Apple M4 with Node.js 24, this is what it added:

- 0.1 s to the whole command, once
- 25 ms and 15 MB of memory to each Node.js process
- less than 0.1 ms to a request of 1 KB, and 1.5 ms to one of 100 KB of JSON
- about 0.1 s to a body of 5 MB, or 0.25 s with `--track`

It keeps at most 50 MB of unread content.

## What it does not see

- **What you did not use.** Only the code that ran while you were testing counts.
- **The browser.** Analytics scripts on your pages send data on their own.
- **Programs that are not Node.js**, such as `curl` or a Python script, and native add-ons that open their own connections.
- **HTTP/3.**
- **What services do later**, or data that comes back in the answers.
- **Databases.** The connection is listed as `not inspected`, or left out if the database is on this same computer. It does not read the queries.
- **A process or worker thread that your app starts with an `env` of its own**, without `NODE_OPTIONS`, or an npm script that replaces that variable. The report has a `not inspected` line for them.
- **Text that your app encrypts or hashes**, unless it is a hash of a tracked value.

When you run it through `npm`, connections made by npm itself are in the report too. If a library looks up the address by itself and connects without TLS, the report can show the IP address in place of the name.

## Other tools

- [HoundDog.ai](https://github.com/hounddogai/hounddog), [Bearer CLI](https://github.com/Bearer/bearer) and [Privado](https://github.com/Privado-Inc/privado) read your source code. They cover paths that you never run, and more languages and kinds of data. Whoknows shows what left the app in one run, including what an SDK adds by itself. They complement each other.
- [pii-mitm-leak-proxy](https://github.com/jakublech/pii-mitm-leak-proxy) and other tools based on [mitmproxy](https://github.com/mitmproxy/mitmproxy) also look at real traffic, from any language. The app has to go through the proxy and trust its certificate.
- Libraries such as [@redactpii/node](https://www.npmjs.com/package/@redactpii/node) remove personal data from text. You call them in your code, and whoknows can show you where.

## Contributing

It needs Node.js 22.18 or newer. [CONTRIBUTING.md](https://github.com/marden-melo/whoknows/blob/main/CONTRIBUTING.md) shows where things are. If whoknows says `nothing found` for a host that got personal data, please open an issue: that is the bug that matters most here.

## Support

Whoknows is free and will stay free. If it helped you, you can [support it on GitHub Sponsors](https://github.com/sponsors/marden-melo), from any country, or [through Mercado Pago](https://link.mercadopago.com.br/hangup) if you are in Brazil.

## License

[MIT](https://github.com/marden-melo/whoknows/blob/main/LICENSE)
