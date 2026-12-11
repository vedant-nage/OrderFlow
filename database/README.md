# Database

PostgreSQL initializes migrations from `database/migrations` through Docker Compose.

Reset the local database:

```sh
docker compose down -v
docker compose up --build postgres
```
