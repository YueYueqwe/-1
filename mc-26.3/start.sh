#!/usr/bin/env bash
# 启动脚本：需要 Java 25+（java -version 检查）
cd "$(dirname "$0")"
java -Xms1G -Xmx2G -jar server.jar nogui
