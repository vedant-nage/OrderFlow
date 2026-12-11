data "aws_availability_zones" "available" {
  state = "available"
}

locals {
  name               = "${var.project_name}-${var.environment}"
  availability_zones = length(var.availability_zones) > 0 ? var.availability_zones : slice(data.aws_availability_zones.available.names, 0, 2)
  subnet_count       = length(local.availability_zones)
  public_subnets     = [for index in range(local.subnet_count) : cidrsubnet(var.vpc_cidr, 8, index)]
  private_subnets    = [for index in range(local.subnet_count) : cidrsubnet(var.vpc_cidr, 8, index + local.subnet_count)]
  database_url       = "postgresql://${urlencode(var.db_username)}:${urlencode(random_password.database.result)}@${aws_db_instance.postgres.address}:${aws_db_instance.postgres.port}/${var.db_name}?sslmode=require"
  cors_origins       = length(var.cors_origins) > 0 ? var.cors_origins : ["https://${var.domain_name}"]
}

resource "random_password" "database" {
  length  = 32
  special = false
}

resource "aws_vpc" "main" {
  cidr_block           = var.vpc_cidr
  enable_dns_support   = true
  enable_dns_hostnames = true

  tags = { Name = "${local.name}-vpc" }
}

resource "aws_internet_gateway" "main" {
  vpc_id = aws_vpc.main.id

  tags = { Name = "${local.name}-igw" }
}

resource "aws_subnet" "public" {
  count                   = local.subnet_count
  vpc_id                  = aws_vpc.main.id
  availability_zone       = local.availability_zones[count.index]
  cidr_block              = local.public_subnets[count.index]
  map_public_ip_on_launch = false

  tags = { Name = "${local.name}-public-${count.index + 1}" }
}

resource "aws_subnet" "private" {
  count             = local.subnet_count
  vpc_id            = aws_vpc.main.id
  availability_zone = local.availability_zones[count.index]
  cidr_block        = local.private_subnets[count.index]

  tags = { Name = "${local.name}-private-${count.index + 1}" }
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.main.id

  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.main.id
  }

  tags = { Name = "${local.name}-public" }
}

resource "aws_route_table_association" "public" {
  count          = local.subnet_count
  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public.id
}

resource "aws_eip" "nat" {
  domain = "vpc"

  tags = { Name = "${local.name}-nat" }
}

resource "aws_nat_gateway" "main" {
  allocation_id = aws_eip.nat.id
  subnet_id     = aws_subnet.public[0].id

  depends_on = [aws_internet_gateway.main]

  tags = { Name = "${local.name}-nat" }
}

resource "aws_route_table" "private" {
  vpc_id = aws_vpc.main.id

  route {
    cidr_block     = "0.0.0.0/0"
    nat_gateway_id = aws_nat_gateway.main.id
  }

  tags = { Name = "${local.name}-private" }
}

resource "aws_route_table_association" "private" {
  count          = local.subnet_count
  subnet_id      = aws_subnet.private[count.index].id
  route_table_id = aws_route_table.private.id
}

resource "aws_security_group" "load_balancer" {
  name        = "${local.name}-alb"
  description = "Public HTTP access to the OrderFlow load balancer."
  vpc_id      = aws_vpc.main.id

  ingress {
    description = "HTTPS"
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }

  ingress {
    description = "HTTP redirect to HTTPS"
    from_port   = 80
    to_port     = 80
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }

  egress {
    description = "Forward application traffic within the VPC."
    from_port   = 3001
    to_port     = 3002
    protocol    = "tcp"
    cidr_blocks = [aws_vpc.main.cidr_block]
  }

  tags = { Name = "${local.name}-alb" }
}

resource "aws_security_group" "application" {
  name        = "${local.name}-app"
  description = "OrderFlow ECS task network access."
  vpc_id      = aws_vpc.main.id

  ingress {
    description     = "Application traffic from the load balancer."
    from_port       = var.container_port
    to_port         = var.container_port
    protocol        = "tcp"
    security_groups = [aws_security_group.load_balancer.id]
  }

  ingress {
    description     = "Payment Service traffic from the load balancer."
    from_port       = 3002
    to_port         = 3002
    protocol        = "tcp"
    security_groups = [aws_security_group.load_balancer.id]
  }

  ingress {
    description = "Internal service traffic between OrderFlow tasks."
    from_port   = 3002
    to_port     = 3004
    protocol    = "tcp"
    self        = true
  }

  egress {
    description = "HTTPS access for AWS APIs and payment providers."
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }

  egress {
    description = "SMTP delivery."
    from_port   = 25
    to_port     = 25
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }

  egress {
    description = "SMTP delivery."
    from_port   = 465
    to_port     = 465
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }

  egress {
    description = "SMTP delivery."
    from_port   = 587
    to_port     = 587
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }

  egress {
    description = "Internal service traffic."
    from_port   = 3001
    to_port     = 3004
    protocol    = "tcp"
    cidr_blocks = [aws_vpc.main.cidr_block]
  }

  egress {
    description = "DNS over UDP within the VPC."
    from_port   = 53
    to_port     = 53
    protocol    = "udp"
    cidr_blocks = [aws_vpc.main.cidr_block]
  }

  egress {
    description = "DNS over TCP within the VPC."
    from_port   = 53
    to_port     = 53
    protocol    = "tcp"
    cidr_blocks = [aws_vpc.main.cidr_block]
  }

  egress {
    description = "PostgreSQL access within the VPC."
    from_port   = 5432
    to_port     = 5432
    protocol    = "tcp"
    cidr_blocks = [aws_vpc.main.cidr_block]
  }

  tags = { Name = "${local.name}-app" }
}

resource "aws_security_group" "database" {
  name        = "${local.name}-db"
  description = "PostgreSQL access from OrderFlow ECS tasks only."
  vpc_id      = aws_vpc.main.id

  ingress {
    description     = "PostgreSQL from the application."
    from_port       = 5432
    to_port         = 5432
    protocol        = "tcp"
    security_groups = [aws_security_group.application.id]
  }

  tags = { Name = "${local.name}-db" }
}

resource "aws_db_subnet_group" "main" {
  name       = "${local.name}-db"
  subnet_ids = aws_subnet.private[*].id

  tags = { Name = "${local.name}-db" }
}

resource "aws_db_instance" "postgres" {
  identifier                 = "${local.name}-postgres"
  engine                     = "postgres"
  instance_class             = var.db_instance_class
  allocated_storage          = var.db_allocated_storage
  max_allocated_storage      = var.db_max_allocated_storage
  storage_type               = "gp3"
  storage_encrypted          = true
  db_name                    = var.db_name
  username                   = var.db_username
  password                   = random_password.database.result
  port                       = 5432
  multi_az                   = true
  db_subnet_group_name       = aws_db_subnet_group.main.name
  vpc_security_group_ids     = [aws_security_group.database.id]
  publicly_accessible        = false
  backup_retention_period    = var.db_backup_retention_days
  deletion_protection        = true
  skip_final_snapshot        = false
  final_snapshot_identifier  = "${local.name}-postgres-final"
  auto_minor_version_upgrade = true
  copy_tags_to_snapshot      = true

  tags = { Name = "${local.name}-postgres" }
}

resource "aws_secretsmanager_secret" "database_url" {
  name                    = "${local.name}/database-url"
  description             = "OrderFlow PostgreSQL connection URL."
  recovery_window_in_days = 7

  tags = { Name = "${local.name}-database-url" }
}

resource "aws_secretsmanager_secret_version" "database_url" {
  secret_id = aws_secretsmanager_secret.database_url.id
  secret_string = jsonencode({
    DATABASE_URL = local.database_url
  })
}

resource "aws_sqs_queue" "payments_dlq" {
  name                      = "${local.name}-payments-dlq"
  message_retention_seconds = var.queue_message_retention_seconds
  sqs_managed_sse_enabled   = true

  tags = { Name = "${local.name}-payments-dlq" }
}

resource "aws_sqs_queue" "payments" {
  name                       = "${local.name}-payments"
  visibility_timeout_seconds = 60
  message_retention_seconds  = var.queue_message_retention_seconds
  sqs_managed_sse_enabled    = true

  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.payments_dlq.arn
    maxReceiveCount     = 5
  })

  tags = { Name = "${local.name}-payments" }
}

resource "aws_sqs_queue" "notifications_dlq" {
  name                      = "${local.name}-notifications-dlq"
  message_retention_seconds = var.queue_message_retention_seconds
  sqs_managed_sse_enabled   = true

  tags = { Name = "${local.name}-notifications-dlq" }
}

resource "aws_sqs_queue" "notifications" {
  name                       = "${local.name}-notifications"
  visibility_timeout_seconds = 60
  message_retention_seconds  = var.queue_message_retention_seconds
  sqs_managed_sse_enabled    = true

  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.notifications_dlq.arn
    maxReceiveCount     = 5
  })

  tags = { Name = "${local.name}-notifications" }
}

resource "aws_s3_bucket" "orders" {
  bucket_prefix = "${local.name}-orders-"
  force_destroy = false

  tags = { Name = "${local.name}-orders" }
}

resource "aws_s3_bucket_public_access_block" "orders" {
  bucket                  = aws_s3_bucket.orders.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "orders" {
  bucket = aws_s3_bucket.orders.id

  rule {
    bucket_key_enabled = true

    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.orders.arn
    }
  }
}

resource "aws_kms_key" "orders" {
  description             = "Encrypts OrderFlow order objects in S3."
  deletion_window_in_days = 7
  enable_key_rotation     = true

  tags = { Name = "${local.name}-orders" }
}

resource "aws_s3_bucket_versioning" "orders" {
  bucket = aws_s3_bucket.orders.id

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_lb" "main" {
  name                       = substr("${local.name}-alb", 0, 32)
  internal                   = false
  load_balancer_type         = "application"
  drop_invalid_header_fields = true
  security_groups            = [aws_security_group.load_balancer.id]
  subnets                    = aws_subnet.public[*].id

  tags = { Name = "${local.name}-alb" }
}

resource "aws_route53_record" "application" {
  zone_id = var.route53_zone_id
  name    = var.domain_name
  type    = "A"

  alias {
    name                   = aws_lb.main.dns_name
    zone_id                = aws_lb.main.zone_id
    evaluate_target_health = true
  }
}

resource "aws_lb_target_group" "application" {
  name        = substr("${local.name}-app", 0, 32)
  port        = var.container_port
  protocol    = "HTTP"
  target_type = "ip"
  vpc_id      = aws_vpc.main.id

  health_check {
    enabled             = true
    path                = "/health"
    matcher             = "200-399"
    interval            = 30
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }

  resource "aws_lb_target_group" "payments" {
    name        = substr("${local.name}-payments", 0, 32)
    port        = 3002
    protocol    = "HTTP"
    target_type = "ip"
    vpc_id      = aws_vpc.main.id

    health_check {
      enabled             = true
      path                = "/health"
      matcher             = "200-399"
      interval            = 30
      healthy_threshold   = 2
      unhealthy_threshold = 3
    }

    tags = { Name = "${local.name}-payments" }
  }

  tags = { Name = "${local.name}-app" }
}

resource "aws_lb_listener" "http" {
  load_balancer_arn = aws_lb.main.arn
  port              = 80
  protocol          = "HTTP"

  default_action {
    type = "redirect"

    redirect {
      port        = "443"
      protocol    = "HTTPS"
      status_code = "HTTP_301"
    }
  }
}

resource "aws_lb_listener" "https" {
  load_balancer_arn = aws_lb.main.arn
  port              = 443
  protocol          = "HTTPS"
  certificate_arn   = var.acm_certificate_arn
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.application.arn
  }
}

resource "aws_lb_listener_rule" "payments" {
  listener_arn = aws_lb_listener.https.arn
  priority     = 10

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.payments.arn
  }

  condition {
    path_pattern {
      values = ["/payments", "/payments/*"]
    }
  }
}

resource "aws_ecs_cluster" "main" {
  name = local.name

  setting {
    name  = "containerInsights"
    value = "enabled"
  }

  tags = { Name = local.name }
}

resource "aws_cloudwatch_log_group" "application" {
  name              = "/ecs/${local.name}"
  retention_in_days = 30

  tags = { Name = "${local.name}-application" }
}

data "aws_iam_policy_document" "ecs_task_assume_role" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "task_execution" {
  name               = "${local.name}-execution"
  assume_role_policy = data.aws_iam_policy_document.ecs_task_assume_role.json

  tags = { Name = "${local.name}-execution" }
}

resource "aws_iam_role_policy_attachment" "task_execution" {
  role       = aws_iam_role.task_execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_iam_role_policy" "read_database_url" {
  name = "${local.name}-read-database-url"
  role = aws_iam_role.task_execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Action = ["secretsmanager:GetSecretValue"]
      Resource = compact([
        aws_secretsmanager_secret.database_url.arn,
        var.payment_secrets_arn != "" ? var.payment_secrets_arn : null,
        var.notification_secrets_arn != "" ? var.notification_secrets_arn : null
      ])
    }]
  })
}

resource "aws_iam_role" "task" {
  name               = "${local.name}-task"
  assume_role_policy = data.aws_iam_policy_document.ecs_task_assume_role.json

  tags = { Name = "${local.name}-task" }
}

resource "aws_iam_role_policy" "application_access" {
  name = "${local.name}-application-access"
  role = aws_iam_role.task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = ["sqs:SendMessage", "sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility", "sqs:GetQueueAttributes", "sqs:GetQueueUrl"]
        Resource = [
          aws_sqs_queue.payments.arn,
          aws_sqs_queue.notifications.arn,
          aws_sqs_queue.payments_dlq.arn,
          aws_sqs_queue.notifications_dlq.arn
        ]
      },
      {
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
        Resource = "${aws_s3_bucket.orders.arn}/*"
      },
      {
        Effect   = "Allow"
        Action   = ["s3:ListBucket"]
        Resource = aws_s3_bucket.orders.arn
      },
      {
        Effect   = "Allow"
        Action   = ["kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey", "kms:DescribeKey"]
        Resource = aws_kms_key.orders.arn
      }
    ]
  })
}

locals {
  database_secret = {
    name      = "DATABASE_URL"
    valueFrom = "${aws_secretsmanager_secret.database_url.arn}:DATABASE_URL::"
  }
  application_logs = {
    logDriver = "awslogs"
    options = {
      "awslogs-group"         = aws_cloudwatch_log_group.application.name
      "awslogs-region"        = var.aws_region
      "awslogs-stream-prefix" = "ecs"
    }
  }
  payment_secrets = var.payment_secrets_arn != "" ? [
    { name = "RAZORPAY_KEY_ID", valueFrom = "${var.payment_secrets_arn}:RAZORPAY_KEY_ID::" },
    { name = "RAZORPAY_KEY_SECRET", valueFrom = "${var.payment_secrets_arn}:RAZORPAY_KEY_SECRET::" },
    { name = "RAZORPAY_WEBHOOK_SECRET", valueFrom = "${var.payment_secrets_arn}:RAZORPAY_WEBHOOK_SECRET::" }
  ] : []
  notification_secrets = var.notification_secrets_arn != "" ? [
    { name = "SMTP_URL", valueFrom = "${var.notification_secrets_arn}:SMTP_URL::" },
    { name = "MAIL_FROM", valueFrom = "${var.notification_secrets_arn}:MAIL_FROM::" }
  ] : []
}

resource "aws_ecs_task_definition" "application" {
  family                   = local.name
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.task_cpu
  memory                   = var.task_memory
  execution_role_arn       = aws_iam_role.task_execution.arn
  task_role_arn            = aws_iam_role.task.arn

  container_definitions = jsonencode([{
    name      = "order-service"
    image     = var.container_image
    essential = true
    portMappings = [{
      containerPort = var.container_port
      hostPort      = var.container_port
      protocol      = "tcp"
    }]
    command = ["sh", "-c", "npm run db:migrate && node dist/server.js"]
    environment = [
      { name = "PORT", value = tostring(var.container_port) },
      { name = "NODE_ENV", value = "production" },
      { name = "AWS_REGION", value = var.aws_region },
      { name = "CORS_ORIGINS", value = join(",", local.cors_origins) }
    ]
    secrets = [local.database_secret]
    healthCheck = {
      command     = ["CMD-SHELL", "node -e \"fetch('http://127.0.0.1:${var.container_port}/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\""]
      interval    = 30
      timeout     = 5
      retries     = 3
      startPeriod = 45
    }
    logConfiguration = local.application_logs
  }])

  tags = { Name = "${local.name}-task" }
}

resource "aws_ecs_task_definition" "payment" {
  family                   = "${local.name}-payment"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.task_cpu
  memory                   = var.task_memory
  execution_role_arn       = aws_iam_role.task_execution.arn
  task_role_arn            = aws_iam_role.task.arn

  container_definitions = jsonencode([{
    name         = "payment-service"
    image        = var.payment_container_image
    essential    = true
    portMappings = [{ containerPort = 3002, hostPort = 3002, protocol = "tcp" }]
    environment = [
      { name = "PORT", value = "3002" },
      { name = "NODE_ENV", value = "production" },
      { name = "AWS_REGION", value = var.aws_region },
      { name = "PAYMENT_QUEUE_URL", value = aws_sqs_queue.payments.url },
      { name = "NOTIFICATION_QUEUE_URL", value = aws_sqs_queue.notifications.url },
      { name = "PAYMENT_PROVIDER", value = var.payment_provider },
      { name = "CORS_ORIGINS", value = join(",", local.cors_origins) }
    ]
    secrets = concat([local.database_secret], local.payment_secrets)
    healthCheck = {
      command     = ["CMD-SHELL", "node -e \"fetch('http://127.0.0.1:3002/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\""]
      interval    = 30
      timeout     = 5
      retries     = 3
      startPeriod = 45
    }
    logConfiguration = local.application_logs
  }])

  tags = { Name = "${local.name}-payment-task" }
}

resource "aws_ecs_task_definition" "notification" {
  family                   = "${local.name}-notification"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.task_cpu
  memory                   = var.task_memory
  execution_role_arn       = aws_iam_role.task_execution.arn
  task_role_arn            = aws_iam_role.task.arn

  container_definitions = jsonencode([{
    name         = "notification-service"
    image        = var.notification_container_image
    essential    = true
    portMappings = [{ containerPort = 3003, hostPort = 3003, protocol = "tcp" }]
    environment = [
      { name = "PORT", value = "3003" },
      { name = "NODE_ENV", value = "production" },
      { name = "AWS_REGION", value = var.aws_region },
      { name = "NOTIFICATION_QUEUE_URL", value = aws_sqs_queue.notifications.url }
    ]
    secrets = concat([local.database_secret], local.notification_secrets)
    healthCheck = {
      command     = ["CMD-SHELL", "node -e \"fetch('http://127.0.0.1:3003/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\""]
      interval    = 30
      timeout     = 5
      retries     = 3
      startPeriod = 45
    }
    logConfiguration = local.application_logs
  }])

  tags = { Name = "${local.name}-notification-task" }
}

resource "aws_ecs_task_definition" "outbox" {
  family                   = "${local.name}-outbox"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.task_cpu
  memory                   = var.task_memory
  execution_role_arn       = aws_iam_role.task_execution.arn
  task_role_arn            = aws_iam_role.task.arn

  container_definitions = jsonencode([{
    name         = "outbox-worker"
    image        = var.outbox_container_image
    essential    = true
    portMappings = [{ containerPort = 3004, hostPort = 3004, protocol = "tcp" }]
    environment = [
      { name = "PORT", value = "3004" },
      { name = "AWS_REGION", value = var.aws_region },
      { name = "PAYMENT_QUEUE_URL", value = aws_sqs_queue.payments.url },
      { name = "NOTIFICATION_QUEUE_URL", value = aws_sqs_queue.notifications.url },
      { name = "PAYMENT_DLQ_URL", value = aws_sqs_queue.payments_dlq.url },
      { name = "NOTIFICATION_DLQ_URL", value = aws_sqs_queue.notifications_dlq.url }
    ]
    secrets = [local.database_secret]
    healthCheck = {
      command     = ["CMD-SHELL", "node -e \"fetch('http://127.0.0.1:3004/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\""]
      interval    = 30
      timeout     = 5
      retries     = 3
      startPeriod = 45
    }
    logConfiguration = local.application_logs
  }])

  tags = { Name = "${local.name}-outbox-task" }
}

resource "aws_ecs_service" "application" {
  name                  = "${local.name}-service"
  cluster               = aws_ecs_cluster.main.id
  task_definition       = aws_ecs_task_definition.application.arn
  desired_count         = var.desired_count
  launch_type           = "FARGATE"
  wait_for_steady_state = true

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets          = aws_subnet.private[*].id
    security_groups  = [aws_security_group.application.id]
    assign_public_ip = false
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.application.arn
    container_name   = "order-service"
    container_port   = var.container_port
  }

  depends_on = [
    aws_lb_listener.https,
    aws_iam_role_policy_attachment.task_execution,
    aws_iam_role_policy.read_database_url
  ]

  tags = { Name = "${local.name}-service" }
}

resource "aws_ecs_service" "payment" {
  name            = "${local.name}-payment-service"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.payment.arn
  desired_count   = var.desired_count
  launch_type     = "FARGATE"

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets          = aws_subnet.private[*].id
    security_groups  = [aws_security_group.application.id]
    assign_public_ip = false
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.payments.arn
    container_name   = "payment-service"
    container_port   = 3002
  }

  depends_on = [
    aws_lb_listener_rule.payments,
    aws_ecs_service.application,
    aws_iam_role_policy_attachment.task_execution,
    aws_iam_role_policy.read_database_url,
    aws_iam_role_policy.application_access
  ]

  tags = { Name = "${local.name}-payment-service" }
}

resource "aws_ecs_service" "notification" {
  name            = "${local.name}-notification-service"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.notification.arn
  desired_count   = var.notification_desired_count
  launch_type     = "FARGATE"

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets          = aws_subnet.private[*].id
    security_groups  = [aws_security_group.application.id]
    assign_public_ip = false
  }

  depends_on = [
    aws_ecs_service.application,
    aws_iam_role_policy_attachment.task_execution,
    aws_iam_role_policy.read_database_url,
    aws_iam_role_policy.application_access
  ]

  tags = { Name = "${local.name}-notification-service" }
}

resource "aws_ecs_service" "outbox" {
  name            = "${local.name}-outbox-worker"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.outbox.arn
  desired_count   = var.outbox_desired_count
  launch_type     = "FARGATE"

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets          = aws_subnet.private[*].id
    security_groups  = [aws_security_group.application.id]
    assign_public_ip = false
  }

  depends_on = [
    aws_ecs_service.application,
    aws_iam_role_policy_attachment.task_execution,
    aws_iam_role_policy.read_database_url,
    aws_iam_role_policy.application_access
  ]

  tags = { Name = "${local.name}-outbox-worker" }
}
