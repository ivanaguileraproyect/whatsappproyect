# WhatsApp Bot Dashboard 🤖

Proyecto de integración de WhatsApp con panel de control web.

## Características
- Autenticación segura.
- Control manual de conexión WhatsApp.
- Respuestas automáticas personalizables.
- Historial de mensajes en tiempo real.

## Requisitos
- [Node.js](https://nodejs.org/) (Recomendado v18 o superior)

## Instalación

1. Clona el repositorio:
   ```bash
   git clone <url-de-tu-repo>
   ```
2. Instala las dependencias:
   ```bash
   npm install
   ```
3. Inicia el bot:
   ```bash
   npm start
   ```

## Uso
1. Entra a `http://localhost:3000`
2. Logueate con:
   - **Usuario**: `admin`
   - **Contraseña**: `admin123`
3. Dale a **Iniciar WhatsApp** y escanea el QR.

## Seguridad
Este proyecto usa la carpeta `auth_info_whatsapp` para guardar tu sesión. **Nunca compartas esta carpeta** ni la subas a GitHub. El archivo `.gitignore` ya está configurado para evitar accidentes.
