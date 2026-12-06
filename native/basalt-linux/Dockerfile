FROM ubuntu:24.04

ARG NODE_VERSION=v22.21.1

RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    build-essential clang cmake ninja-build pkg-config ca-certificates curl git \
    libgtk-4-dev libpango1.0-dev libglib2.0-dev \
    libgoogle-glog-dev libboost-dev libboost-regex-dev libfmt-dev \
    libdouble-conversion-dev libgflags-dev libssl-dev libcurl4-openssl-dev \
  && case "$(dpkg --print-architecture)" in \
    amd64) node_arch=x64 ;; \
    arm64) node_arch=arm64 ;; \
    *) echo "Unsupported Linux architecture: $(dpkg --print-architecture)" >&2; exit 1 ;; \
  esac \
  && curl -fsSL "https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-linux-${node_arch}.tar.xz" -o /tmp/node.tar.xz \
  && tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 \
  && rm /tmp/node.tar.xz \
  && npm install --global pnpm@11.17.0 \
  && apt-get clean \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /home/ubuntu/repos/desktop-rust
