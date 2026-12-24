# Security

Please report vulnerabilities in private, through [Report a vulnerability](https://github.com/marden-melo/whoknows/security/advisories/new), and not in a public issue.

Fixes go into the latest version.

Whoknows runs inside your app and reads what it sends, including passwords and keys. It keeps this in memory only until it is read, and stores only hosts, kinds of data and field names. It sends nothing anywhere. A value that ends up in the output, in a file or in the network is a vulnerability.

While a command runs, its notes and the values given to `--track` stay in a temporary folder that only your user can open. The folder is deleted at the end. If whoknows itself is killed with `SIGKILL`, the folder stays, with a name that starts with `whoknows-`.

A value given to `--track` is also in the history of your terminal and in the list of processes. Use test data.

A saved file has the names of the hosts that your app talks to. Think about that before you commit one to a public repository.
