#!/bin/sh
# Copia de seguridad diaria de Cierre. Se ejecuta con cron (ver README).
#  - Copia consistente de la base de datos (aunque la app esté en marcha).
#  - Guarda 30 días de copias de la base de datos.
#  - Si STORAGEBOX está definido (p. ej. u123456@u123456.your-storagebox.de),
#    sube la base de datos y las fotos a un Storage Box de Hetzner.
set -eu

DATA=/var/lib/cierre
DEST=/var/backups/cierre
STORAGEBOX="${STORAGEBOX:-}"

mkdir -p "$DEST"
sqlite3 "$DATA/cierre.db" ".backup '$DEST/cierre-$(date +%F).db'"
find "$DEST" -name 'cierre-*.db' -mtime +30 -delete

if [ -n "$STORAGEBOX" ]; then
	rsync -a -e 'ssh -p 23' "$DEST/" "$STORAGEBOX:cierre/db/"
	rsync -a -e 'ssh -p 23' "$DATA/fotos/" "$STORAGEBOX:cierre/fotos/"
fi
