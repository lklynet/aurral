FROM debian:trixie-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates clang git lld
ADD --checksum=sha256:6722f48ec0407017595c0539682077132385607710f1657e3766884a6483365b https://github.com/anomalyco/blood/releases/download/v0.0.28/blood-0.0.28-linux-x86_64.tar.gz /tmp/blood.tar.gz
RUN mkdir /opt/blood && tar -xzf /tmp/blood.tar.gz -C /opt/blood
WORKDIR /src
COPY relay/blood .
RUN /opt/blood/blood build relay.main -o /relay

FROM debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=build /relay /usr/local/bin/relay
USER 1000
EXPOSE 8080
CMD ["relay"]
