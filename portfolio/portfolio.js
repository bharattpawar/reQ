// Smooth scrolling
const navLinks = document.querySelectorAll('nav a');

navLinks.forEach(link => {
    link.addEventListener('click', function(e) {
        e.preventDefault();
        const targetId = this.getAttribute('href').substring(1);
        const targetElement = document.getElementById(targetId);

        window.scrollTo({
            top: targetElement.offsetTop - 50, // adjust for header height
            behavior: 'smooth'
        });
    });
});

// Form validation (basic)
const form = document.querySelector('form');
form.addEventListener('submit', function(e) {
    const nameInput = document.querySelector('input[type="text"]');
    const emailInput = document.querySelector('input[type="email"]');
    const messageInput = document.querySelector('textarea');

    if (!nameInput.value || !emailInput.value || !messageInput.value) {
        alert('Please fill in all fields');
        e.preventDefault(); // prevent form submission
    }
});