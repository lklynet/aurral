# Connect relay in Blood

A port of the relay in the folder above to [Blood](https://github.com/anomalyco/blood). It takes the same settings and speaks the same protocol to Aurral servers and browsers.

```sh
blood build relay.main -o relay
```

You need Blood 0.0.28 and Clang 16 or later. Blood is pre-release software: a bug that would fail one request in Node can stop the whole program here, so run it under something that restarts it.
