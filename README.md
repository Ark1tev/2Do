# Cierre — checklist de cierre del local

Web app para el cierre diario. Incluye la lista de comprobaciones, fotos de evidencia con fecha, hora, tarea y persona estampadas, y el historial de cierres. Se instala en el iPhone desde Safari (*Compartir → Añadir a pantalla de inicio*).

- **Servidor** (`server/`): Node 24 sin dependencias. Los datos van en SQLite y las fotos como `.jpg` en disco.
- **App** (`public/`): guarda una copia en el móvil y una cola de cambios. Sin cobertura se sigue marcando y haciendo fotos, y todo se sube al volver la conexión.
- **Acceso**: con el PIN del local. Cada móvil lo pide una vez. Tras 8 fallos desde una IP, esa IP espera 15 minutos. Tras 50 fallos en 24 h en total, ningún móvil nuevo puede entrar hasta que bajen (los que ya tienen sesión siguen funcionando).
- **Días cerrados**: no cambian hasta que se reabren. Si un móvil sin conexión marca algo después del cierre, se ignora. Sus fotos sí se guardan como evidencia.
- **Varios móviles**: comparten el mismo cierre. Se actualiza cada 20 s y al volver a la app.
- **Fotos borradas**: desaparecen de la app, pero el archivo se queda en el servidor como evidencia.
- **Eliminar un cierre**: desde el historial, abriendo el día. Lo puede hacer cualquiera con sesión y desaparece en todos los móviles. Se guarda una copia en la tabla `deleted_days` y las fotos se quedan en disco.
- **Hora de corte**: un cierre hecho antes de las 6:00 cuenta como del día anterior (`CUTOFF_HOUR` en `public/app.js`).

## Probar en local

```
node tools/dev.js
```

Abre http://localhost:5173. El PIN es `1234` y los datos se guardan en `data-dev/`.

Tests (arrancan el servidor en una carpeta temporal):

```
npm test
```

## Desplegar con Coolify

1. En Coolify, ve a **+ New Resource**, elige este repositorio de GitHub y la rama `main`.
2. **Build Pack**: `Docker Compose`. El archivo es `/docker-compose.yml`.
3. En **Environment Variables**, define `CIERRE_PIN` con el PIN del local. Usa al menos 6 cifras: es la única barrera de acceso (con menos de 4 el servidor no arranca).
4. En el servicio `cierre`, pon tu dominio en **Domains** (p. ej. `https://cierre.tudominio.com`). El dominio tiene que tener un registro DNS **A** que apunte a la IP del servidor. Coolify pone el HTTPS solo.
5. Pulsa **Deploy**.

También vale el Build Pack `Dockerfile`. En ese caso, pon el puerto `8080` y añade a mano un volumen persistente montado en `/data`.

**Datos**: todo está en el volumen `cierre-data`, montado en `/data`:

| Qué | Dónde |
| --- | --- |
| Base de datos | `/data/cierre.db` |
| Fotos | `/data/fotos/AAAA-MM/` |
| Copias diarias de la base de datos | `/data/backups/` (se guardan 30 días; se cambia con `BACKUP_KEEP_DAYS`) |

El volumen se conserva entre despliegues. **No borres el recurso en Coolify marcando la opción de borrar volúmenes**: se perderían todas las fotos y el historial.

**Copias de seguridad**: las copias diarias de `/data/backups` están en el mismo disco que los datos. Activa también las **Backups de Hetzner** en la consola (*Server → Backups*). Así, si el servidor falla, se puede recuperar todo, fotos incluidas.

**Actualizar**: haz push a `main` y pulsa *Redeploy* en Coolify (o activa el despliegue automático por webhook).

## Instalar en Hetzner sin Coolify (Ubuntu 24.04)

Necesitas un dominio o subdominio con un registro DNS **A** que apunte a la IP del servidor (p. ej. `cierre.tudominio.com`).

Como root en el servidor:

```sh
# 1. Programas
curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
apt install -y nodejs caddy sqlite3 git
ufw allow OpenSSH && ufw allow 80 && ufw allow 443 && ufw --force enable

# 2. Usuario y carpeta de datos
useradd --system --home /var/lib/cierre --shell /usr/sbin/nologin cierre
mkdir -p /var/lib/cierre && chown cierre:cierre /var/lib/cierre

# 3. Código
git clone https://github.com/Ark1tev/2Do.git /opt/cierre

# 4. Configuración: pon aquí el PIN del local
cp /opt/cierre/deploy/cierre.env.example /etc/cierre.env
chmod 600 /etc/cierre.env
nano /etc/cierre.env

# 5. Servicio
cp /opt/cierre/deploy/cierre.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now cierre
systemctl status cierre

# 6. HTTPS: cambia cierre.example.com por tu dominio
cp /opt/cierre/deploy/Caddyfile /etc/caddy/Caddyfile
nano /etc/caddy/Caddyfile
systemctl reload caddy
```

Después abre `https://tu-dominio` en el iPhone con Safari, mete el PIN y añádela a la pantalla de inicio.

## Copias de seguridad

Sin copias, si el servidor falla se pierden todas las evidencias. Haz las dos cosas:

1. **Backups de Hetzner**: actívalos en la consola de Hetzner, en *Server → Backups*. Hacen una copia diaria de todo el servidor y guardan 7.
2. **Copia diaria propia**: guarda 30 días de la base de datos y, opcionalmente, lo sube todo a un Storage Box.

   ```sh
   echo '30 7 * * * root sh /opt/cierre/deploy/backup.sh' > /etc/cron.d/cierre-backup
   ```

   Para subirlo a un Storage Box, añade `STORAGEBOX=uXXXXX@uXXXXX.your-storagebox.de` al principio de esa línea de cron. Antes tienes que configurar una clave SSH del servidor en el Storage Box.

## Actualizar

```sh
cd /opt/cierre && git pull && systemctl restart cierre
```

Si cambias archivos de `public/`, sube `VERSION` en `public/sw.js` para que los móviles cojan la versión nueva.

## Dónde están los datos

| Qué | Dónde |
| --- | --- |
| Base de datos (tareas, marcas, cierres) | `/var/lib/cierre/cierre.db` |
| Fotos | `/var/lib/cierre/fotos/AAAA-MM/AAAA-MM-DD_<id>.jpg` |
| Copias diarias de la base de datos | `/var/backups/cierre/` |

Los iconos se regeneran con `node tools/make-icons.js`.
