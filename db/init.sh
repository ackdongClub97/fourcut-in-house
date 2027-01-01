#!/bin/bash
# 처음 실행할 때 한 번: 개발용과 테스트용 DB에 같은 테이블을 만든다.
set -e
run() { mysql -uroot -p"$MYSQL_ROOT_PASSWORD" "$@"; }
run -e "CREATE DATABASE fourcut_test; GRANT ALL ON fourcut_test.* TO 'fourcut'@'%';"
run fourcut < /schema.sql
run fourcut_test < /schema.sql
