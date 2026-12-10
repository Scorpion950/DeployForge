output "vpc_id" {
  description = "ID of the DeployForge VPC."
  value       = aws_vpc.main.id
}

output "public_subnet_id" {
  description = "ID of the DeployForge public subnet."
  value       = aws_subnet.public.id
}

output "security_group_id" {
  description = "ID of the DeployForge web security group."
  value       = aws_security_group.web.id
}

output "ami_id" {
  description = "ID of the selected Amazon Linux 2023 AMI."
  value       = data.aws_ami.al2023.id
}

output "instance_id" {
  description = "ID of the DeployForge EC2 web-server instance."
  value       = aws_instance.web.id
}

output "instance_public_ip" {
  description = "Public IPv4 address assigned to the EC2 web server."
  value       = aws_instance.web.public_ip
}

output "instance_public_dns" {
  description = "Public DNS hostname assigned to the EC2 web server."
  value       = aws_instance.web.public_dns
}

output "web_url" {
  description = "HTTP URL to verify Nginx connectivity."
  value       = "http://${aws_instance.web.public_ip}"
}
