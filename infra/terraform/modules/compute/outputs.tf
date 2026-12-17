output "instance_id" {
  value = aws_instance.host.id
}

output "instance_arn" {
  value = aws_instance.host.arn
}

output "instance_type" {
  value = aws_instance.host.instance_type
}

output "ami_id" {
  value = aws_instance.host.ami
}

output "private_ip" {
  value = aws_instance.host.private_ip
}

output "public_ip" {
  value = aws_instance.host.public_ip
}

output "root_volume_id" {
  value = try(aws_instance.host.root_block_device[0].volume_id, null)
}

output "ssm_document_name" {
  value = aws_ssm_document.runtime.name
}
