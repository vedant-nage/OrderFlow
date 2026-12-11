output "load_balancer_url" {
  description = "HTTPS URL for the OrderFlow APIs. /payments routes to Payment Service; other API paths route to Order Service."
  value       = "https://${var.domain_name}"
}

output "ecs_cluster_name" {
  description = "ECS cluster running the OrderFlow services."
  value       = aws_ecs_cluster.main.name
}

output "order_service_name" {
  description = "ECS Order Service name."
  value       = aws_ecs_service.application.name
}

output "payment_service_name" {
  description = "ECS Payment Service name."
  value       = aws_ecs_service.payment.name
}

output "notification_service_name" {
  description = "ECS Notification Service name."
  value       = aws_ecs_service.notification.name
}

output "outbox_worker_name" {
  description = "ECS Outbox Worker name."
  value       = aws_ecs_service.outbox.name
}

output "database_endpoint" {
  description = "Private RDS PostgreSQL endpoint."
  value       = aws_db_instance.postgres.address
}

output "database_secret_arn" {
  description = "Secrets Manager ARN containing the application database URL."
  value       = aws_secretsmanager_secret.database_url.arn
}

output "payments_queue_url" {
  description = "SQS payment queue URL."
  value       = aws_sqs_queue.payments.url
}

output "payments_dead_letter_queue_url" {
  description = "SQS payment dead-letter queue URL."
  value       = aws_sqs_queue.payments_dlq.url
}

output "notifications_queue_url" {
  description = "SQS notification queue URL."
  value       = aws_sqs_queue.notifications.url
}

output "notifications_dead_letter_queue_url" {
  description = "SQS notification dead-letter queue URL."
  value       = aws_sqs_queue.notifications_dlq.url
}

output "orders_bucket_name" {
  description = "S3 bucket for order objects."
  value       = aws_s3_bucket.orders.id
}
