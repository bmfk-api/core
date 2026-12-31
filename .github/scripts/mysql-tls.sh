#!/usr/bin/env bash
# A MySQL that accepts only TLS connections, for packages/api/test/mysql-tls.test.ts.
# Writes into $1: ca.pem (signed the server's certificate, for "localhost") and other-ca.pem (signed nothing the
# server has). "db.wrong.test" resolves to the server too but isn't in its certificate. Every key is made here,
# for this run only; none is committed.
set -euo pipefail
dir="$1"
: "${BMFK_TEST_MYSQL_PASSWORD:?set BMFK_TEST_MYSQL_PASSWORD}"
mkdir -p "$dir"
cd "$dir"

openssl req -x509 -newkey rsa:2048 -nodes -keyout ca-key.pem -out ca.pem -subj "/CN=bmfk test CA" -days 2 2>/dev/null
openssl req -x509 -newkey rsa:2048 -nodes -keyout other-ca-key.pem -out other-ca.pem -subj "/CN=bmfk other CA" -days 2 2>/dev/null
openssl req -newkey rsa:2048 -nodes -keyout server-key.pem -out server.csr -subj "/CN=localhost" 2>/dev/null
printf "subjectAltName=DNS:localhost\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n" > server.ext
openssl x509 -req -in server.csr -CA ca.pem -CAkey ca-key.pem -CAcreateserial -out server.pem -days 2 -extfile server.ext 2>/dev/null
chmod 644 server-key.pem   # read by the mysql user inside the container; a throwaway key

echo "127.0.0.1 db.wrong.test" | sudo tee -a /etc/hosts > /dev/null

docker run -d --name mysql-tls -p 3306:3306 \
  -e MYSQL_ROOT_PASSWORD="$BMFK_TEST_MYSQL_PASSWORD" -e MYSQL_DATABASE=bmfk_test \
  -v "$dir":/certs:ro mysql:8.4 \
  --ssl-ca=/certs/ca.pem --ssl-cert=/certs/server.pem --ssl-key=/certs/server-key.pem --require-secure-transport=ON

# The image initializes, restarts, and only then listens on TCP.
for _ in $(seq 1 90); do
  if docker exec mysql-tls mysql -uroot -p"$BMFK_TEST_MYSQL_PASSWORD" -h127.0.0.1 -e "SELECT 1" bmfk_test > /dev/null 2>&1; then
    echo "MySQL with TLS is up"
    exit 0
  fi
  sleep 2
done
docker logs mysql-tls 2>&1 | tail -50
exit 1
